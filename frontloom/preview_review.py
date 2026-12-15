"""只读计算旧快照的待审指纹，不补签、不发布，也不输出工作区 Cookie。"""
import json
from hashlib import sha256

from . import preview_deployment as preview


def review(project):
    from .app import settings, writable_root
    receipt = project.get('write_receipt') or {}
    files = receipt.get('files')
    if not (preview.owner(settings.preview_project_id) and project.get('path') == str(preview.SOURCE)
            and project.get('writable') and writable_root(preview.SOURCE)
            and set(receipt) == {'files', 'pages', 'at'} and receipt.get('at')
            and isinstance(files, list) and files and all(isinstance(f, str) for f in files)
            and len(set(files)) == len(files)):
        raise ValueError('不是当前授权项目的原始写回回执。')
    base = json.loads(preview.BASE.read_text())
    hashes = {}
    for name in preview.ASSETS:
        path = preview.SOURCE / preview.PREFIX / name
        if path.resolve() != path or not path.is_file() or path.stat().st_size > 4_000_000:
            raise ValueError('静态文件路径或大小异常。')
        digest = sha256(path.read_bytes()).hexdigest()
        if digest != base[name]:
            hashes[preview.PREFIX + name] = digest
    if set(hashes) != set(files):
        raise ValueError('快照差异与旧回执不一致。')
    preview.bundle(preview.SOURCE, hashes, legacy=True)
    return {'fingerprint': fingerprint(receipt, hashes), 'hashes': hashes}


def fingerprint(receipt, hashes):
    from .app import settings
    return preview.identity(dict(workspace=settings.preview_workspace_sha256, project=settings.preview_project_id,
                                 root=str(preview.SOURCE), receipt=receipt, files=hashes,
                                 base=json.loads(preview.BASE.read_text())))


def matches_signed(receipt):
    from .app import settings
    original = {k: v for k, v in receipt.items() if k not in ('preview_hashes', 'preview_review', 'deployment_token')}
    hashes = receipt.get('preview_hashes')
    files = original.get('files')
    return (isinstance(hashes, dict) and isinstance(files, list) and bool(files)
            and all(isinstance(f, str) for f in files) and len(files) == len(hashes) and set(hashes) == set(files)
            and fingerprint(original, hashes) == receipt.get('preview_review') == settings.preview_review_sha256)


def approved(project):
    from .app import settings
    if not settings.preview_review_sha256:
        return None
    try:
        result = review(project)
    except (OSError, ValueError, KeyError, RuntimeError):
        return None
    return result if result['fingerprint'] == settings.preview_review_sha256 else None


def inspect_workspace():
    from .app import browser_workspace, settings
    for folder in settings.data_dir.iterdir():
        if sha256(folder.name.encode()).hexdigest() != settings.preview_workspace_sha256:
            continue
        token = browser_workspace.set(folder.name)
        try:
            project = json.loads((folder / 'projects.json').read_text())[settings.preview_project_id]
            return review(project)
        finally:
            browser_workspace.reset(token)
    raise ValueError('未找到预设工作区。')


if __name__ == '__main__':
    try:
        print(json.dumps(inspect_workspace(), indent=2))
    except (OSError, ValueError, KeyError, RuntimeError):
        raise SystemExit('核验失败：检查工作区、回执、读写权限、基线和文件差异。') from None
