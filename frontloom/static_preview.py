"""Isolated static-project preview releases for the 8795 test deployment."""
import html
import json
import mimetypes
import os
import re
import shutil
import subprocess
from hashlib import sha256
from pathlib import Path, PurePosixPath
from uuid import uuid4

from fastapi import HTTPException
from fastapi.responses import FileResponse, HTMLResponse

from .project_storage import atomic_text

RECIPE = 'frontloom-static-8795'
PUBLISH = Path('/app/preview-8795')
MAX_FILES = 128
MAX_FILE_BYTES = 2_000_000
MAX_TOTAL_BYTES = 8_000_000
EXTENSIONS = {'.html', '.css', '.js', '.mjs', '.json', '.xml', '.txt', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf'}
PRIVATE = {'Cache-Control': 'private, no-store', 'Vary': 'Cookie', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'}
SANDBOX_CSP = ("sandbox allow-scripts; default-src * data: blob:; script-src * 'unsafe-inline' 'unsafe-eval' data: blob:; "
               "style-src * 'unsafe-inline' data: blob:; img-src * data: blob:; font-src * data:; "
               "connect-src 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'")


def configured(root=None):
    from .app import settings
    from .deployment import deployment_recipe
    if root is not None:
        return deployment_recipe(root) == RECIPE
    return any(entry.partition('=')[2] == RECIPE for entry in settings.deployment_projects.split(':'))


def workspace_key():
    from .app import browser_workspace, settings
    value = browser_workspace.get()
    if configured() and settings.isolate_browser_workspaces and value:
        return sha256(value.encode()).hexdigest()
    return None


def project_dir(project_id, *, create=False):
    key = workspace_key()
    if not key or not re.fullmatch(r'[a-f0-9]{12}', project_id):
        raise ValueError('缺少隔离工作区或项目标识。')
    folder = PUBLISH / 'static' / key / project_id
    if PUBLISH.is_symlink():
        raise ValueError('发布状态目录不允许软链接。')
    current = PUBLISH
    for part in ('static', key, project_id):
        current = current / part
        if current.is_symlink():
            raise ValueError('发布状态目录不允许软链接。')
    if not folder.resolve().is_relative_to(PUBLISH.resolve()):
        raise ValueError('发布路径越界。')
    if create:
        folder.mkdir(parents=True, exist_ok=True)
    return folder


def entrypoint(manifest):
    entries = sorted(name for name in manifest if PurePosixPath(name).suffix.lower() == '.html')
    if not entries:
        raise ValueError('静态项目至少需要一个 HTML 页面。')
    return 'index.html' if 'index.html' in entries else entries[0]


def scan(root):
    root = Path(root).resolve(strict=True)
    for path in root.rglob('*'):
        if path.is_symlink():
            raise ValueError('静态项目不允许软链接。')
    files, total = {}, 0
    try:
        from .app import inventory
        names, _ = inventory(root)
        allowed = sorted(name for name in names if Path(name).suffix.lower() in EXTENSIONS)
        for name in allowed:
            path = root / name
            if path.is_symlink() or path.resolve() != path or not path.is_file():
                raise ValueError('静态项目不允许软链接或越界文件。')
            size = path.stat().st_size
            if size > MAX_FILE_BYTES:
                raise ValueError('静态文件超过大小限制。')
            total += size
            if len(files) >= MAX_FILES or total > MAX_TOTAL_BYTES:
                raise ValueError('静态项目超过文件数量或总大小限制。')
            files[name] = sha256(path.read_bytes()).hexdigest()
    except HTTPException as exc:
        raise ValueError('静态项目未通过项目清单校验。') from exc
    if not any(PurePosixPath(name).suffix.lower() in {'.html', '.htm'} for name in files):
        raise ValueError('静态项目至少需要一个 HTML 页面。')
    return files


def info(root, project_id, project):
    from .app import writable_root
    if not configured(root) or not project_id or not workspace_key() or project.get('source_mode', 'server') != 'server':
        return {'enabled': False, 'configured': False, 'worker_ready': False, 'reason': 'project_not_configured'}
    ready = PUBLISH.is_dir() and os.access(PUBLISH, os.W_OK | os.X_OK)
    writable = bool(project.get('writable') and writable_root(root))
    details = {'target': '8795-static', 'configured': True, 'enabled': ready and writable,
               'worker_ready': ready, 'reason': 'worker_unavailable' if not ready else 'ready' if writable else 'readonly',
               'preview_url': f'/preview/{project_id}/'}
    receipt = project.get('write_receipt') or {}
    if receipt:
        try:
            valid = (receipt.get('deployment_token') and receipt.get('preview_project') == project_id
                     and isinstance(receipt.get('preview_manifest'), dict)
                     and scan(root) == receipt['preview_manifest'])
        except (OSError, ValueError):
            valid = False
        if not valid:
            details.update(enabled=False, reason='unverified')
    from .app import browser_workspace
    current = load_state(project_id)
    if current.get('receipt') and current['receipt'] == fingerprint(receipt) and current.get('status') in ('succeeded', 'failed'):
        details.update(job=current.get('job'), status=current.get('status'), error=current.get('error'))
    return details


def bind(root, receipt, project_id, changes):
    manifest = scan(root)
    changed = receipt.get('files')
    if (not isinstance(changed, list) or set(changed) != set(changes or {})
            or any(name not in manifest for name in changed)):
        raise ValueError('写回文件不属于已核验的静态项目。')
    for name, change in changes.items():
        content = change.get('after') if isinstance(change, dict) else None
        if (not isinstance(content, str) or sha256(content.encode('utf-8')).hexdigest() != manifest[name]
                or (Path(root) / name).read_text(encoding='utf-8') != content):
            raise ValueError('写回内容与静态项目文件不一致。')
    receipt.update(preview_manifest=manifest, preview_project=project_id, deployment_token=uuid4().hex)


def fingerprint(receipt):
    return sha256(json.dumps(receipt, sort_keys=True).encode()).hexdigest()


def load_state(project_id):
    try:
        value = json.loads((project_dir(project_id) / 'state.json').read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def relocated(text, project_id, job, manifest):
    prefix = f'/preview-content/{project_id}/{job}/'
    text = re.sub(r"""(?<![\w.-])/(?=[?#"')\s]|$)""", prefix + entrypoint(manifest), text)
    for name in sorted(manifest, key=len, reverse=True):
        if PurePosixPath(name).suffix.lower() not in EXTENSIONS:
            continue
        escaped = re.escape(name)
        boundary = r"""(?=$|[?#"')\s])"""
        text = re.sub(r'(?<![\w.-])/' + escaped + boundary, prefix + name, text)
    return text


def publish(root, project_id, project):
    details = info(root, project_id, project)
    if details['reason'] == 'worker_unavailable':
        raise HTTPException(503, '隔离预览目录暂不可用，请恢复后重试。')
    if not details['enabled']:
        raise HTTPException(403, '请检查当前静态项目的写回记录、目录和读写状态。')
    receipt = project['write_receipt']
    from . import visual_gate, render_gate
    visual_gate.authorize_release(project_id, project, root)
    try:
        folder = project_dir(project_id, create=True)
    except (OSError, ValueError) as exc:
        raise HTTPException(503, '独立预览项目目录暂不可用，未切换版本。') from exc
    key = fingerprint(receipt)
    previous = load_state(project_id)
    if previous.get('receipt') == key and previous.get('status') == 'succeeded':
        return {'job': previous['job']}
    job = uuid4().hex
    output = folder / job
    candidate_entry = entrypoint(receipt['preview_manifest'])
    candidate_files = sorted(receipt['preview_manifest'])
    record = dict(previous, job=job, project=project_id, receipt=key, status='failed',
                  candidate_entry=candidate_entry, candidate_files=candidate_files)
    pointer = folder / 'state.json'
    try:
        atomic_text(pointer, json.dumps(record))
    except OSError as exc:
        raise HTTPException(503, '独立预览状态暂不可写，未受理发布。') from exc
    try:
        assets, _ = visual_gate.bundle(root, {})
        routes = receipt.get('render_routes') or (receipt.get('render_check') or {}).get('proof', {}).get('routes', {})
        if (not routes or not isinstance(routes, dict)
                or {entry.split('#', 1)[0] for entry in routes} - set(assets)):
            raise ValueError('写回回执缺少有效页面范围。')
        if scan(root) != receipt['preview_manifest']:
            raise ValueError('静态项目在发布前已变化。')
        output.mkdir()
        for name, expected_digest in receipt['preview_manifest'].items():
            source = Path(root) / name
            data = source.read_bytes()
            if sha256(data).hexdigest() != expected_digest:
                raise ValueError('静态文件校验不一致。')
            destination = output / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            if source.suffix.lower() in {'.js', '.mjs'}:
                data = relocated(data.decode('utf-8'), project_id, job, receipt['preview_manifest']).encode('utf-8')
                subprocess.run(['node', '--check'], input=data, check=True, timeout=5,
                               env={}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            elif source.suffix.lower() in {'.html', '.htm', '.css'}:
                data = relocated(data.decode('utf-8'), project_id, job, receipt['preview_manifest']).encode('utf-8')
            destination.write_bytes(data)
        from . import render_gate
        final_assets = {}
        final_asset_bytes = {}
        render_prefix = f'preview-content/{project_id}/{job}'
        for name in assets:
            path = output / name
            if path.suffix.lower() in {'.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf'}:
                import base64
                value = 'base64:' + base64.b64encode(path.read_bytes()).decode('ascii')
            else:
                value = path.read_text(encoding='utf-8')
            final_asset_bytes[name] = value
            final_assets[f'{render_prefix}/{name}'] = value
        render_entries = [f'{render_prefix}/{name}' for name in routes]
        result = render_gate.check_files(final_assets, render_entries, capture=True,
                                         workspace=False, widths=(375,))
        checked = {item['entry']: item for item in result['checked']}
        if (result['status'] != 'passed' or set(checked) != set(render_entries)
                or any(item['pageErrors'] for item in result['checked'])):
            raise HTTPException(409, '发布前独立页面复检未通过。')
        import base64
        for name, value in final_asset_bytes.items():
            expected_bytes = base64.b64decode(value[7:]) if value.startswith('base64:') else value.encode('utf-8')
            if (output / name).read_bytes() != expected_bytes:
                raise HTTPException(409, '发布目录中的独立静态文件与复检内容不一致。')
        visual_gate.authorize_release(project_id, project, root)
        completed = dict(record, active=job, previous=previous.get('active'),
                         entry=candidate_entry, files=candidate_files,
                         previous_entry=previous.get('entry'), previous_files=previous.get('files'),
                         status='succeeded')
        completed.pop('candidate_entry', None)
        completed.pop('candidate_files', None)
        atomic_text(pointer, json.dumps(completed))
    except HTTPException:
        shutil.rmtree(output, ignore_errors=True)
        record['error'] = 'render'
        atomic_text(pointer, json.dumps(record))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        shutil.rmtree(output, ignore_errors=True)
        record['error'] = 'integrity'
        atomic_text(pointer, json.dumps(record))
    return {'job': job}


def status(job):
    key = workspace_key()
    if not key:
        raise HTTPException(404, 'Deployment not found.')
    for folder in (PUBLISH / 'static' / key).glob('*/state.json'):
        try:
            current = json.loads(folder.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if current.get('job') == job:
            return {'status': current['status'], **({'error': current['error']} if current.get('error') else {})}
    raise HTTPException(404, 'Deployment not found.')


def current_asset(project_id, job, path, request):
    from .app import project_record, project_path
    try:
        project = project_record(project_id)
        root = project_path(project_id)
        if not configured(root):
            raise HTTPException(404, 'Preview not found.')
        state = load_state(project_id)
        if job not in (state.get('active'), state.get('previous')) or not re.fullmatch(r'[a-f0-9]{32}', job):
            raise HTTPException(404, 'Preview not found.')
        allowed = state.get('files') if job == state.get('active') else state.get('previous_files')
        if not isinstance(allowed, list) or path not in allowed:
            raise HTTPException(404, 'Preview not found.')
        if Path(path).suffix.lower() in {'.html', '.htm'} and request.headers.get('sec-fetch-dest') != 'iframe':
            raise HTTPException(404, 'Preview must be opened inside its isolated frame.')
        if not path or '\\' in path or path.startswith('/') or any(part in ('', '.', '..') for part in path.split('/')):
            raise HTTPException(404, 'Preview not found.')
        candidate = (project_dir(project_id) / job / path).resolve(strict=True)
        version_root = (project_dir(project_id) / job).resolve(strict=True)
        if not candidate.is_relative_to(version_root) or not candidate.is_file():
            raise HTTPException(404, 'Preview not found.')
        headers = dict(PRIVATE)
        headers['Content-Security-Policy'] = SANDBOX_CSP
        headers['Content-Type'] = mimetypes.guess_type(candidate.name)[0] or 'application/octet-stream'
        return FileResponse(candidate, headers=headers)
    except FileNotFoundError as exc:
        raise HTTPException(404, 'Preview not found.') from exc


def open_project(project_id):
    from .app import project_record
    project = project_record(project_id)
    current = load_state(project_id)
    job = current.get('active')
    entry = current.get('entry') or 'index.html'
    if (not configured(Path(project['path'])) or not isinstance(job, str)
            or not re.fullmatch(r'[a-f0-9]{32}', job) or entry not in current.get('files', [])):
        raise HTTPException(404, 'Preview not found.')
    content = (f'<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
               f'<title>{html.escape(project.get("name") or "Project preview")}</title>'
               '<style>html,body,iframe{margin:0;width:100%;height:100%;border:0}iframe{display:block}</style></head><body>'
               f'<iframe title="Project preview" sandbox="allow-scripts" src="/preview-content/{project_id}/{job}/{html.escape(entry, quote=True)}"></iframe>'
               '</body></html>')
    return HTMLResponse(content, headers={**PRIVATE, 'Content-Security-Policy': "default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'"})
