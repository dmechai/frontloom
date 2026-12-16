"""按工作区读写项目、核对源码版本并加载侧车索引。"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any
from . import project_storage
from fastapi import HTTPException
from . import brief_material, page_analysis
from .source_index import VERSION as INDEX_VERSION, Index, load_json, save_json, source_paths
from .source_requests import digest
from .inventory_identity import discovered_pages, exclusion

# 在调用时读取应用绑定，保留运行时替换的配置、上下文与回调。


def workspace_data() -> Path:
    from .app import browser_workspace, settings

    workspace = browser_workspace.get()
    return settings.data_dir / workspace if workspace else settings.data_dir


def projects_file() -> Path:
    from .app import workspace_data

    return workspace_data() / "projects.json"


def load_projects() -> dict[str, Any]:
    try:
        return json.loads(projects_file().read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_projects(data: dict[str, Any]) -> None:
    project_storage.save(projects_file(), data)


def permitted_path(raw: str) -> Path:
    from .app import settings

    path = Path(raw).expanduser().resolve()
    if not path.is_dir() or not any(path == root or root in path.parents for root in settings.roots):
        raise HTTPException(400, "项目目录不可用：请填写已存在且有权限访问的项目目录。")
    return path


def separate_page_history(project):
    """仅活跃页面进入业务逻辑；读取旧数据时只在内存分离，写操作才落盘。"""
    excluded = {item['path']: item for field in ('inventory_skipped_routes', 'inventory_skipped_panels')
                for item in project.get(field) or [] if item.get('path') and exclusion(item)}
    pages = project.get('pages') or []
    ids = {p.get('path') or p.get('route'): p['id'] for p in pages if p.get('id')}
    history = {p['id']: p for p in project.get('archived_pages') or []}
    active = []
    for page in pages:
        path = page.get('path') or page.get('route')
        if ((path in excluded and page.get('priority') != 'manual' and not page.get('identity_confirmed'))
                or page.get('discovery') == 'legacy_excluded' or page.get('merged_into')):
            history[page['id']] = page
        else:
            active.append(page)
    for old in history.values():
        old.update(selected=False, discovery='legacy_excluded')
        item = excluded.get(old.get('path') or old.get('route'))
        if item:
            old['discovery_exclusion_reason'] = item.get('reason', '该条目已归并或不是独立页面')
            target = ids.get(item.get('canonical_path')) if item.get('canonical_path') else None
            if target:
                old['merged_into'] = target
    if history:
        project['archived_pages'] = list(history.values())
        project['pages'] = active


def project_record(project_id: str) -> dict[str, Any]:
    projects = load_projects()
    if project_id not in projects:
        raise HTTPException(404, "Project not found")
    project = projects[project_id]
    analysis = project.get('analysis') or {}
    legacy_pages = analysis.pop('pages', [])
    if project.get('analysis', {}) is None:
        project['analysis'] = {}
    if project.get('pages') is None:
        project['pages'] = legacy_pages or []
    # 旧版本只保存发现列表，任务中断后仍可恢复候选供用户选择。
    if not project.get("pages") and not project.get("analysis") and not project.get("source_read_status"):
        directory = source_directory(project_id)
        if load_json(directory / "attempt.json").get("pending"):
            candidates = load_json(directory / "candidates.json")
            if isinstance(candidates, list) and 0 < len(candidates) <= 100:
                recovered = discovered_pages(candidates, [], project.get('archived_pages'))
                # 中断恢复只是内存视图，首次保存前多次 GET 也必须使用同一个编号。
                for page in recovered:
                    page['id'] = digest([project_id, page.get('stable_key'), page.get('path'), page.get('panelId')])[:10]
                project['pages'] = recovered
                project["source_read_status"] = {"state": "incomplete", "detail": "上次盘点中断，已保留发现的候选。"}
    separate_page_history(project)
    return project


def project_path(project_id: str) -> Path:
    from .app import project_record

    return permitted_path(project_record(project_id)["path"])


def inventory(root: Path, *, probe: bool = False) -> tuple[list[str], list[dict[str, str]]]:
    """兼容清单与可读性探测接口；不再拼装待发送的源码摘录。"""
    from .app import settings

    files, readable = [], []
    for name in source_paths(root, exclude=settings.data_dir.resolve(), probe=probe):
        files.append(name)
        if not readable:
            try:
                with (root / name).open(encoding="utf-8", errors="replace") as stream:
                    if any(block.strip() for block in iter(lambda: stream.read(4096), "")):
                        readable.append({"path": name})
            except OSError:
                continue
        if probe and readable:
            break
    return files, readable


def source_tree_fingerprint(root: Path) -> str:
    from .app import inventory

    paths, _ = inventory(root)
    digest = sha256()
    for name in paths:
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        try:
            with (root / name).open("rb") as source:
                for block in iter(lambda: source.read(65536), b""):
                    digest.update(block)
        except OSError:
            continue
        digest.update(b"\0")
    return digest.hexdigest()

def verify_source(path: Path) -> dict[str, int]:
    from .app import inventory

    files, snippets = inventory(path)
    if not snippets:
        raise HTTPException(422, "No readable source files found. Check the directory and mount permissions.")
    return {"readable": True, "indexed_files": len(files)}


def source_metadata(root: Path, *, strong=False) -> tuple[str, int]:
    from .app import settings

    snapshot = sha256()
    count = 0
    for name in source_paths(root, exclude=settings.data_dir.resolve(), metadata_only=True):
        stat = (root / name).stat()
        if strong:
            snapshot.update(f'{stat.st_dev}:{stat.st_ino}:{stat.st_ctime_ns}\0'.encode())
        snapshot.update(f'{name}\0{stat.st_mtime_ns}:{stat.st_size}\0'.encode())
        count += 1
    return ('v2:' if strong else '') + snapshot.hexdigest(), count


source_checks = {}


def checked_source(project_id, root):
    from .app import workspace_data

    metadata, count = source_metadata(root, strong=True)
    if not count:
        raise HTTPException(422, '没有可读源码，请检查项目目录。')
    cached = source_checks.get((workspace_data(), project_id))
    if cached and cached[0] == metadata:
        return cached
    actual = source_tree_fingerprint(root)
    if metadata != source_metadata(root, strong=True)[0]:
        raise HTTPException(409, 'Source changed during verification. Retry.')
    source_checks[workspace_data(), project_id] = (metadata, actual)
    return metadata, actual


def verify_generation(project_id, project, root=None):
    if project.get('source_mode') == 'scratch':
        return
    expected = project.get('analysis', {}).get('design_brief_fingerprint')
    actual = checked_source(project_id, root or permitted_path(project['path']))[1]
    if expected and actual != expected:
        raise HTTPException(409, '源码已变化，请到文档页核对共享方向，点击「刷新源码依据并保存」。')
    return actual


@project_storage.serialized
def store(project_id: str, record: dict[str, Any]) -> None:
    from .app import project_record

    project = project_record(project_id)
    record = dict(record)
    analysis_success = bool(record.pop('_analysis_success', False))
    if 'source_read_status' in record:
        status = record.get('source_read_status') or {}
        state = status.get('state')
        if state in {'incomplete', 'failed', 'cancelled', 'discovered'} or (state == 'ready' and analysis_success):
            now = datetime.now(timezone.utc).isoformat()
            project['last_analysis_status'] = 'success' if state == 'ready' else state
            project['last_analysis_at'] = now
            project['last_analysis_detail'] = status.get('detail') or ''
            if state == 'ready' and analysis_success:
                project['last_analysis_success_at'] = now
        elif state == 'empty':
            project['last_analysis_status'] = 'discovered'
            project['last_analysis_at'] = datetime.now(timezone.utc).isoformat()
            project['last_analysis_detail'] = status.get('detail') or ''
        elif state == 'running':
            project['last_analysis_status'] = 'running'
            project['last_analysis_at'] = datetime.now(timezone.utc).isoformat()
    project.update(record)
    separate_page_history(project)
    projects = load_projects()
    projects[project_id] = project
    save_projects(projects)


def source_directory(project_id: str) -> Path:
    from .app import workspace_data

    return workspace_data() / "source-index" / digest(project_id)


async def scan_structure(project_id: str, root: Path) -> Index:
    from .app import settings

    index = await asyncio.to_thread(Index.scan, root, settings.data_dir.resolve())
    if not index.files:
        raise HTTPException(422, "没有可读取的合规源文件，请检查目录和读取权限。")
    await asyncio.to_thread(save_json, source_directory(project_id) / "structure.json",
                            {"version": INDEX_VERSION, "files": index.files, "aliases": index.aliases})
    return index


async def brief_sources(project_id, project, targets):
    if project.get('analysis', {}).get('on_demand'):
        analysis = project['analysis']
        if not analysis.get('inventory_confirmed') or not targets or any(
                p['id'] not in analysis['confirmed_page_ids'] or p.get('analysis_status') != 'ready'
                or not p.get('evidence_refs') or not p.get('source_fingerprint')
                or not p.get('source_coverage', {}).get('complete') for p in targets):
            raise HTTPException(409, '所选页面的源码依据尚未就绪，请完成分析后再起草。')
    root = permitted_path(project["path"])
    cached = await asyncio.to_thread(load_json, source_directory(project_id) / "structure.json")
    index = (Index(cached["files"], cached.get("aliases", []), root_mount=root.name) if cached.get("version") == INDEX_VERSION
             else await scan_structure(project_id, root))
    try:
        material = await asyncio.to_thread(brief_material.materials, index, root, targets, project["pages"])
    except HTTPException:
        if not cached or all(p.get("evidence_refs") for p in targets):
            raise
        index = await scan_structure(project_id, root)
        material = await asyncio.to_thread(brief_material.materials, index, root, targets, project["pages"])
    versions, excerpts, neighbors = material
    await asyncio.to_thread(page_analysis.verify_versions, index, root, versions)
    return index, versions, excerpts, neighbors
