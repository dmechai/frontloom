"""每个浏览器会话、项目和任务目标只保留最近一次状态。查询不修改文件。"""
import json
from hashlib import sha256

from .project_storage import atomic_text


def read(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return {'status': 'interrupted'}


def save(path, job_id, status):
    atomic_text(path, json.dumps({'id': job_id, 'status': status}))


def page_file(plan, page_id):
    return plan.with_name('brief-' + sha256(page_id.encode()).hexdigest() + '.json')


def code_file(plan):
    return plan.with_name('implementation-job.json')


def recover_code(plan):
    record = read(code_file(plan))
    status = record.get('status')
    if status == 'unknown':
        return {'status': status, 'reason': 'result_unknown'}
    if status in ('failed', 'cancelled', 'complete', 'write_failed', 'partial_failure'):
        return {'status': status}
    if status == 'writing':
        return {'status': 'write_interrupted'}
    if not plan.exists():
        return {'status': 'interrupted' if status else 'idle'}
    data = read(plan)
    if record.get('id') and record['id'] != data.get('task_id'):
        return {'status': 'interrupted'}
    if not data.get('token') or not data.get('files'):
        return {'status': 'interrupted'}
    if not data.get('diff') or not data.get('validation'):
        return {'status': 'legacy_plan'}
    proposal = {key: data.get(key) for key in ('token', 'diff', 'validation', 'coverage')}
    if isinstance(data.get('basis_summary'), dict):
        proposal['basis'] = data['basis_summary']
    if data.get('render_check'):
        proposal['render_check'] = data['render_check']
    return {'status': 'ready', 'proposal': proposal}
