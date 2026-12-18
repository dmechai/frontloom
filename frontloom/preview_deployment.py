"""8795 按浏览器工作区隔离静态发布。永不执行快照代码，也不使用宿主机部署队列。"""
import json
import os
import re
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException
from fastapi.responses import FileResponse, HTMLResponse

from .project_storage import atomic_text

RECIPE = 'frontloom-8795'
SOURCE = Path('/host/root/code/frontloom')
PUBLISH = Path('/app/preview-8795')
BASE = Path(__file__).parent / 'preview_base.json'
STATIC = Path(__file__).parent / 'static'
ASSETS = tuple(sorted(p.name for p in STATIC.iterdir() if p.suffix in {'.js', '.css', '.html'}))
PREFIX = 'frontloom/static/'
PRIVATE = {'Cache-Control': 'private, no-store', 'Vary': 'Cookie'}


def configured():
    from .app import settings
    return any(entry.partition('=')[2] == RECIPE for entry in settings.deployment_projects.split(':'))


def workspace_key():
    from .app import browser_workspace, settings
    workspace = browser_workspace.get()
    if configured() and settings.isolate_browser_workspaces and workspace:
        return sha256(workspace.encode()).hexdigest()
    return None


def owner(project_id=None):
    # 仅用于兼容已离线核验的历史回执，普通写回与发布不依赖预设身份。
    from .app import settings
    return (workspace_key() == settings.preview_workspace_sha256
            and re.fullmatch('[a-f0-9]{12}', settings.preview_project_id)
            and project_id in (None, settings.preview_project_id))


def directory(project_id=None):
    from .app import settings
    # 离线回退工具传入的已经是工作区摘要，不应再次哈希。
    key = workspace_key() or settings.preview_workspace_sha256
    if not re.fullmatch('[a-f0-9]{64}', key):
        raise ValueError('缺少工作区。')
    folder = PUBLISH / key
    if project_id and re.fullmatch('[a-f0-9]{12}', project_id):
        folder = folder / project_id
    elif key == settings.preview_workspace_sha256 and re.fullmatch('[a-f0-9]{12}', settings.preview_project_id):
        legacy = folder / settings.preview_project_id
        if (legacy / 'state.json').is_file() and not (folder / 'state.json').exists():
            return legacy
    return folder


def state(project_id=None):
    try:
        data = json.loads((directory(project_id) / 'state.json').read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def info(root, project_id, project):
    from .app import writable_root
    from . import preview_review
    if (root != SOURCE or not project_id or not workspace_key()
            or project.get('source_mode', 'server') != 'server'):
        return dict(enabled=False, configured=False, worker_ready=False, reason='project_not_configured')
    ready = PUBLISH.is_dir() and os.access(PUBLISH, os.W_OK | os.X_OK)
    writable = bool(project.get('writable') and writable_root(root))
    result = dict(target='8795', configured=True, enabled=ready and writable, worker_ready=ready,
                  reason='worker_unavailable' if not ready else 'ready' if writable else 'readonly')
    receipt = project.get('write_receipt') or {}
    hashes = receipt.get('preview_hashes')
    files = receipt.get('files')
    if receipt and (not receipt.get('deployment_token') or not (
            isinstance(hashes, dict) and isinstance(files, list) and files
            and all(isinstance(name, str) and name in hashes for name in files)
            and set(hashes) <= {PREFIX + name for name in ASSETS})) and writable and ready:
        result.update(enabled=False, reason='unverified')
    current = state(project_id if root != SOURCE else None)
    spent = current.get('consumed_review')
    if receipt.get('preview_project', project_id) != project_id:
        result.update(enabled=False, reason='unverified')
    if result['reason'] == 'unverified' and not spent and owner(project_id):
        review = preview_review.approved(project)
        if review:
            result.update(review=review, reason='confirmation_required')
    if receipt.get('preview_review'):
        if spent:
            result.update(enabled=False, reason='consumed')
        elif not owner(project_id) or not preview_review.matches_signed(receipt):
            result.update(enabled=False, reason='unverified')
    if current.get('receipt') and current['receipt'] == identity(receipt) and current.get('project', project_id) == project_id:
        result.update(job=current.get('job'), status=current.get('status'), error=current.get('error'))
    return result


def identity(receipt):
    return sha256(json.dumps(receipt, sort_keys=True).encode()).hexdigest()


def bind(receipt, changes, previous):
    # 只信任本工作区真实写回的内容，不能把同目录中其他改动一并带入发布。
    files = receipt['files']
    if not files or any(name not in {PREFIX + asset for asset in ASSETS} for name in files):
        receipt['preview_unsupported'] = True
        return
    previous_hashes = (previous or {}).get('preview_hashes')
    hashes = previous_hashes.copy() if isinstance(previous_hashes, dict) else {}
    for path in files:
        hashes[path] = sha256(changes[path]['after'].encode()).hexdigest()
    receipt.update(preview_hashes=hashes, deployment_token=uuid4().hex)


def bundle(root, hashes, *, legacy=False):
    """使用一个完整的、受信的前端基线，不把旧版模块拼入新版。"""
    base = json.loads(BASE.read_text())
    candidates = [base]
    if not legacy:
        candidates.append({name: sha256((STATIC / name).read_bytes()).hexdigest() for name in ASSETS})
    result = {}
    for name in ASSETS:
        path = root / PREFIX / name
        if path.resolve() != path or not path.is_file() or path.stat().st_size > 4_000_000:
            raise ValueError('invalid asset')
        data = path.read_bytes()
        digest = sha256(data).hexdigest()
        candidates = [c for c in candidates if hashes.get(PREFIX + name, c.get(name)) == digest]
        if not candidates:
            raise ValueError('unverified asset')
        result[name] = data.decode('utf-8')
    html = result['index.html']
    if not all(ref in html for ref in ('/static/app.js?v=', '/static/style.css?v=')):
        raise ValueError('missing entry')
    return result


def versioned(text, job):
    return re.sub(r'(?<=\.js)\?v=[a-zA-Z0-9]+|(?<=\.css)\?v=[a-zA-Z0-9]+', '?v=' + job, text)


def publish(root, project_id, project):
    details = info(root, project_id, project)
    if details['reason'] == 'worker_unavailable':
        raise HTTPException(503, '预览目录暂不可用，请恢复后重试。')
    if not details['enabled']:
        raise HTTPException(403, '请检查当前项目的写回记录与读写状态。')
    receipt = project['write_receipt']
    from . import visual_gate
    visual_gate.authorize_release(project_id, project, root)
    key = identity(receipt)
    state_project = project_id if root != SOURCE else None
    prior = state(state_project)
    if prior.get('receipt') == key and prior.get('status') == 'succeeded':
        return {'job': prior['job']}
    job = uuid4().hex
    output = directory(state_project) / job
    record = dict(job=job, project=project_id, receipt=key, active=prior.get('active'), previous=prior.get('previous'),
                  consumed_review=prior.get('consumed_review'), status='failed')
    # 先原子记录保守结果。即使进程在构建中被终止，下次也只读到失败和旧版本。
    pointer = directory(state_project) / 'state.json'
    try:
        atomic_text(pointer, json.dumps(record))
    except OSError as exc:
        raise HTTPException(503, '8795 发布目录不可写，未切换版本。') from exc
    try:
        assets = bundle(root, receipt['preview_hashes'], legacy=bool(receipt.get('preview_review')))
        output.mkdir(parents=True)
        for name, text in assets.items():
            text = versioned(text, job)
            if name.endswith('.js') and PREFIX + name in receipt['preview_hashes']:
                subprocess.run(['node', '--input-type=module', '--check'], input=text.encode(), check=True,
                               timeout=5, env={}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (output / name).write_text(text, encoding='utf-8')
        visual_gate.verify_output(receipt, assets, output, job)
        visual_gate.authorize_release(project_id, project, root)
        completed = dict(record, active=job, previous=prior.get('active'), status='succeeded')
        if receipt.get('preview_review'):
            completed['consumed_review'] = receipt['preview_review']
        atomic_text(pointer, json.dumps(completed))
    except HTTPException:
        shutil.rmtree(output, ignore_errors=True)
        record['error'] = 'render'
        try:
            atomic_text(pointer, json.dumps(record))
        except OSError:
            pass
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as exc:
        shutil.rmtree(output, ignore_errors=True)
        record['error'] = ('syntax' if isinstance(exc, subprocess.SubprocessError) else
                           'integrity' if isinstance(exc, (ValueError, RuntimeError)) else 'storage')
        try:
            atomic_text(pointer, json.dumps(record))
        except OSError:
            pass  # 初始失败记录仍指向旧版本。
    return {'job': job}


def status(job):
    if workspace_key():
        current = state()
        if current.get('job') == job:
            return {'status': current['status'], **({'error': current['error']} if current.get('error') else {})}
    raise HTTPException(404, 'Deployment not found.')


def active():
    if workspace_key():
        job = state().get('active')
        if isinstance(job, str) and re.fullmatch('[a-f0-9]{32}', job):
            return job
    return None


def home():
    job = active()
    if job:
        try:
            return HTMLResponse((directory() / job / 'index.html').read_text(), headers=PRIVATE)
        except OSError:
            return None


def asset(path, version):
    if path in ASSETS and version and re.fullmatch('[a-f0-9]{32}', version):
        current = state() if workspace_key() else {}
        if version in (current.get('active'), current.get('previous')):
            return FileResponse(directory() / version / path, headers=PRIVATE)
        raise HTTPException(404, headers=PRIVATE)
