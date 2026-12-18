"""源码恢复和预览回退互相独立。"""
import base64
import json
import re
import tempfile
from hashlib import sha256
from pathlib import Path

from fastapi import HTTPException

from . import project_storage, preview_deployment as preview, static_preview, job_history
from .implementation_sources import implementation_file


def backup_path(key, task_id):
    return key.with_name('restore-' + sha256(task_id.encode()).hexdigest() + '.json')


def save(key, task_id, root, staged, files):
    originals = {path.relative_to(root).as_posix(): base64.b64encode(pair[0].read_bytes()).decode('ascii')
                 for path, pair in staged}
    snapshot = dict(task_id=task_id, root=str(root), originals=originals,
                    hashes={n: sha256(f['after'].encode()).hexdigest() for n, f in files.items()})
    project_storage.atomic_text(backup_path(key, task_id), json.dumps(snapshot))


def delivery_state(pid):
    from . import app
    project = app.project_record(pid)
    key = app.implementation_plan_file(pid)
    receipt = project.get('write_receipt') or {}
    task = receipt.get('task_id')
    state = dict(source_state=receipt.get('source_state', 'unknown' if receipt else 'unchanged'),
                 task_id=task, can_restore_source=False, preview_state='unavailable', active=None)
    if app.implementation_progress.get(key, {}).get('status') == 'partial_failure':
        state['source_state'] = 'partial_failure'
    elif task and state['source_state'] in ('written', 'restoring'):
        state['can_restore_source'] = backup_path(key, task).is_file()
    root = Path(project['path']) if project.get('path') else None
    if root is not None and static_preview.configured(root) and static_preview.workspace_key() and project.get('source_mode', 'server') == 'server':
        current = static_preview.load_state(pid)
        state['preview_state'] = 'unchanged'
        if current.get('project') == pid:
            if current.get('error') == 'restored':
                state['preview_state'] = 'restored'
            elif current.get('status') == 'succeeded' and current.get('active'):
                identity = receipt.get('pre_restore_identity') if state['source_state'] in ('restored', 'restoring') else static_preview.fingerprint(receipt)
                state['preview_state'] = 'switched' if identity and current.get('receipt') == identity else 'previous'
            state['active'] = current.get('active')
            state['can_restore_preview'] = bool(current.get('active') and current.get('status') == 'succeeded'
                                                and re.fullmatch(r'[a-f0-9]{32}', current.get('previous') or '')
                                                and isinstance(current.get('previous_files'), list)
                                                and current.get('previous_entry') in current.get('previous_files', []))
    elif (preview.configured() and preview.workspace_key() and root == preview.SOURCE
            and project.get('source_mode', 'server') == 'server'):
        current = preview.state()
        state['preview_state'] = 'unchanged'
        if current.get('project') == pid:
            if current.get('error') == 'restored':
                state['preview_state'] = 'restored'
            elif current.get('status') == 'succeeded' and current.get('active'):
                identity = receipt.get('pre_restore_identity') if state['source_state'] in ('restored', 'restoring') else preview.identity(receipt)
                state['preview_state'] = 'switched' if identity and current.get('receipt') == identity else 'previous'
            state['active'] = current.get('active')
            state['can_restore_preview'] = bool(current.get('active') and current.get('status') == 'succeeded')
    return state


def restore_source(pid, task_id):
    from . import app
    with app.implementation_lock, project_storage.write_lock():
        project = app.project_record(pid)
        root = app.project_path(pid)
        receipt = project.get('write_receipt') or {}
        key = app.implementation_plan_file(pid)
        backup = backup_path(key, task_id)
        data = job_history.read(backup)
        if (not task_id or receipt.get('task_id') != task_id or data.get('task_id') != task_id
                or project.get('source_mode', 'server') != 'server' or not project.get('writable')
                or not app.writable_root(root) or data.get('root') != str(root)
                or set(data['originals']) != set(receipt['files']) or app.has_active_implementation_job(pid)):
            raise HTTPException(409, '找不到可用的当前写回备份，或项目正在修改。')
        staged = []
        try:
            for name, encoded in data['originals'].items():
                target = implementation_file(root, name)
                original = base64.b64decode(encoded, validate=True)
                if target.read_bytes() == original:
                    continue
                if app.implementation_file_hash(target) != data['hashes'][name]:
                    raise HTTPException(409, '写回后文件已被修改，未覆盖新内容。')
                with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as f:
                    staged.append((target, Path(f.name), data['hashes'][name]))
                    f.write(original)
                Path(f.name).chmod(target.stat().st_mode & 0o777)
            # 先撤销发布资格；中断可用同一备份继续，已恢复文件不重复替换。
            # 恢复源码会改变回执摘要，但不会切换预览；仅用于展示，绝不恢复发布资格。
            record = dict(receipt, source_state='restoring', render_check=None,
                          pre_restore_identity=receipt.get('pre_restore_identity') or preview.identity(receipt))
            record.pop('deployment_token', None)
            app.store(pid, {'write_receipt': record})
            for path, temp, expected in staged:
                if app.implementation_file_hash(path) != expected:
                    raise HTTPException(409, '恢复期间文件有变化，已暂停恢复。')
                temp.replace(path)
            app.store(pid, {'write_receipt': dict(record, source_state='restored')})
            backup.unlink(missing_ok=True)
            app.implementation_progress[key] = {'status': 'restored', 'source_state': 'restored'}
        except OSError as exc:
            raise HTTPException(409, '恢复未完成，请检查权限后重试。') from exc
        finally:
            for _, path, _ in staged:
                path.unlink(missing_ok=True)
        return {'source_state': 'restored', 'preview_state': 'unchanged'}


def restore_preview(pid, active):
    from . import app
    with app.implementation_lock, project_storage.write_lock():
        project = app.project_record(pid)
        root = app.project_path(pid)
        if static_preview.configured(root):
            current = static_preview.load_state(pid)
            previous = current.get('previous')
            if (not static_preview.workspace_key() or not project.get('writable')
                    or project.get('source_mode', 'server') != 'server'
                    or current.get('status') != 'succeeded' or current.get('project') != pid
                    or not re.fullmatch(r'[a-f0-9]{32}', active or '') or current.get('active') != active
                    or not re.fullmatch(r'[a-f0-9]{32}', previous or '')):
                raise HTTPException(409, '独立预览版本已变化、没有可用上版或当前项目不匹配。')

            def complete(version, names):
                if not isinstance(names, list) or not names:
                    return False
                folder = static_preview.project_dir(pid) / version
                try:
                    files = [item for item in folder.rglob('*') if item.is_file()]
                    if any(item.is_symlink() for item in folder.rglob('*')):
                        return False
                    actual = {item.relative_to(folder).as_posix() for item in files}
                    return actual == set(names) and all(
                        not name.startswith('/') and all(part not in ('', '.', '..') for part in name.split('/'))
                        for name in names)
                except OSError:
                    return False

            if (not complete(active, current.get('files'))
                    or not complete(previous, current.get('previous_files'))
                    or current.get('previous_entry') not in current.get('previous_files', [])):
                raise HTTPException(409, '独立预览当前版或上版文件不完整，未切换。')
            current.update(active=previous, previous=None, entry=current['previous_entry'],
                           files=current['previous_files'], status='failed', error='restored')
            for name in ('previous_entry', 'previous_files', 'candidate_entry', 'candidate_files'):
                current.pop(name, None)
            try:
                project_storage.atomic_text(static_preview.project_dir(pid) / 'state.json', json.dumps(current))
            except OSError as exc:
                raise HTTPException(503, '独立预览指针暂不可写，版本未切换。') from exc
            return {'source_state': 'unchanged', 'preview_state': 'restored', 'active': previous}
        if (not preview.configured() or not preview.workspace_key() or root != preview.SOURCE
                or not project.get('writable') or project.get('source_mode', 'server') != 'server'):
            raise HTTPException(403, '当前项目不支持预览回退。')
        state = preview.state()
        previous = state.get('previous')
        if (state.get('status') != 'succeeded' or not re.fullmatch('[a-f0-9]{32}', active)
                or state.get('active') != active or state.get('project') != pid
                or (previous is not None and (not re.fullmatch('[a-f0-9]{32}', previous) or not all(
                    (preview.directory() / previous / name).is_file() for name in preview.ASSETS)))):
            raise HTTPException(409, '预览版本已变化或上版不完整。')
        state.update(active=previous, previous=None, status='failed', error='restored')
        project_storage.atomic_text(preview.directory() / 'state.json', json.dumps(state))
        return {'source_state': 'unchanged', 'preview_state': 'restored', 'active': previous}
