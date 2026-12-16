"""可选宿主机部署适配器。仅在配置项目后接受部署请求。"""
import os
import re
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from fastapi.routing import APIRoute
from pydantic import BaseModel
from starlette.routing import Match

from . import preview_deployment as preview, preview_review, project_storage


class ApplyImplementationInput(BaseModel):
    token: str


class ReviewConfirmation(BaseModel):
    fingerprint: str
    confirmed: bool


class DeploymentRoute(APIRoute):
    def matches(self, scope):
        from .app import settings

        if not settings.deployment_projects.strip():
            return Match.NONE, {}
        return super().matches(scope)


def register(router: APIRouter, *, enabled: bool) -> None:
    # 保留可逐条枚举的路由表。文档根据启动配置生成，请求匹配时复核运行配置。
    router.add_api_route('/api/implementation/{project_id}/deploy', request_deployment,
                         methods=['POST'], status_code=202, route_class_override=DeploymentRoute,
                         include_in_schema=enabled)
    router.add_api_route('/api/implementation/{project_id}/confirm-preview', confirm_preview,
                         methods=['POST'], route_class_override=DeploymentRoute,
                         include_in_schema=enabled and preview.configured())
    router.add_api_route('/api/deployments/{job}', deployment_status, methods=['GET'],
                         route_class_override=DeploymentRoute, include_in_schema=enabled)


def deployment_recipe(root: Path) -> str | None:
    from .app import settings

    for entry in settings.deployment_projects.split(":"):
        path, _, recipe = entry.partition("=")
        if path == str(root) and re.fullmatch(r"[a-z][a-z0-9-]*", recipe):
            return recipe
    return None


def deployment_status_info(root: Path | None, project_id=None, project=None) -> dict[str, object]:
    from .app import settings

    if preview.RECIPE in settings.deployment_projects:
        return preview.info(root, project_id, project or {})

    if not settings.deployment_projects.strip():
        return {"enabled": False, "configured": False, "worker_ready": False, "reason": "disabled"}
    if root is None or not deployment_recipe(root):
        return {"enabled": False, "configured": False, "worker_ready": False, "reason": "project_not_configured"}
    queue = settings.deployment_queue
    worker_ready = bool(queue.is_dir() and os.access(queue, os.W_OK | os.X_OK))
    if not worker_ready:
        return {"enabled": False, "configured": True, "worker_ready": False, "reason": "worker_unavailable"}
    result = {"enabled": True, "configured": True, "worker_ready": True, "reason": "ready"}
    url = settings.deployment_preview_urls.get(deployment_recipe(root), '')
    if re.fullmatch(r'https?://[^\s/@?#]+(?:/[^\s]*)?', url):
        result['preview_url'] = url
    return result


def issue_token(root: Path, receipt: dict, project_id=None, project=None, changes=None) -> None:
    info = deployment_status_info(root, project_id, project)
    if info.get('target') == '8795':
        # 回执绑定写回时的内容；发布目录暂不可用时仍保留校验，发布时复查权限和目录。
        from .app import writable_root
        if project.get('writable') and writable_root(root) and changes:
            previous = project.get('write_receipt') or {}
            if previous.get('preview_review') and info['reason'] != 'consumed':
                previous = {}
            preview.bind(receipt, changes, previous)
            if receipt.get('deployment_token'):
                receipt['preview_project'] = project_id
    elif info['enabled']:
        receipt["deployment_token"] = uuid4().hex


def confirm_preview(project_id: str, payload: ReviewConfirmation) -> dict:
    from .app import implementation_lock, project_path, project_record, store

    if not payload.confirmed or not preview.owner(project_id):
        raise HTTPException(403, '历史核验仅对原绑定工作区有效。')
    with implementation_lock, project_storage.write_lock():
        project = project_record(project_id)
        review = preview.info(project_path(project_id), project_id, project).get('review')
        if not review or review['fingerprint'] != payload.fingerprint:
            raise HTTPException(409, '旧回执、授权或文件已变化，请重新核验。')
        receipt = dict(project['write_receipt'], preview_hashes=review['hashes'],
                       preview_review=payload.fingerprint, deployment_token=uuid4().hex)
        store(project_id, {'write_receipt': receipt})
        return receipt


def request_deployment(project_id: str, payload: ApplyImplementationInput) -> dict[str, str]:
    from .app import implementation_lock, project_path, project_record, settings

    if preview.RECIPE in settings.deployment_projects:
        with implementation_lock, project_storage.write_lock():
            project = project_record(project_id)
            receipt = project.get('write_receipt') or {}
            if not payload.token or receipt.get('deployment_token') != payload.token:
                raise HTTPException(403, '需要本项目当前写回回执的部署凭据。')
            return preview.publish(project_path(project_id), project_id, project)

    project = project_record(project_id)
    receipt = project.get('write_receipt') or {}
    frontend_files = [name for name in receipt.get('files', []) if isinstance(name, str)
                      and Path(name).suffix.lower() in {'.html', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'}]
    if frontend_files and (receipt.get('render_check') or {}).get('status') != 'passed':
        raise HTTPException(403, '当前写回记录未通过浏览器布局体检，无法发布。')
    if project.get('source_mode', 'server') != 'server':
        raise HTTPException(403, '上传分析不提供服务器部署。')
    recipe = deployment_recipe(project_path(project_id))
    if (not recipe or not project.get("writable") or (project.get('write_receipt') or {}).get('preview_hashes')
            or not payload.token or (project.get("write_receipt") or {}).get("deployment_token") != payload.token):
        raise HTTPException(403, "Deployment is available after a successful write to the configured project.")
    queue = settings.deployment_queue
    job = uuid4().hex
    with implementation_lock:
        if (queue / "pending").exists():
            raise HTTPException(409, "A deployment is already queued or running.")
        try:
            (queue / job).write_text("queued", encoding="ascii")
            temporary = queue / f"{job}.request"
            temporary.write_text(f"{job} {recipe}\n", encoding="ascii")
            os.link(temporary, queue / "pending")
            temporary.unlink()
        except FileExistsError as exc:
            raise HTTPException(409, "A deployment is already queued or running.") from exc
        except OSError as exc:
            raise HTTPException(503, "The deployment worker is unavailable.") from exc
    return {"job": job}


def deployment_status(job: str) -> dict[str, str]:
    from .app import settings

    if not settings.deployment_projects or not re.fullmatch(r"[0-9a-f]{32}", job):
        raise HTTPException(404, "Deployment not found.")
    if preview.RECIPE in settings.deployment_projects:
        return preview.status(job)
    try:
        return {"status": (settings.deployment_queue / job).read_text(encoding="ascii").strip()}
    except FileNotFoundError as exc:
        raise HTTPException(404, "Deployment not found.") from exc
