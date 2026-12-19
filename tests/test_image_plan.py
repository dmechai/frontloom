import asyncio
import json
import tempfile
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
import pytest
from frontloom import app as module


def pixel():
    from io import BytesIO
    from PIL import Image
    out = BytesIO()
    Image.new('RGB', (1, 1)).save(out, 'PNG')
    return out.getvalue()


def test_plan_exact_cover_and_retry():
    names = ['商品列表', '筛选栏', '排序栏', '商品信息', '规格选择', '购物车明细']
    pages = [dict(title=name, path=f'/{i}') for i, name in enumerate(names)]
    rows = [dict(title=t, reason=t, paths=paths) for t, paths in [
        ('商品列表页', ['/0', '/1', '/2']), ('商品详情页', ['/3', '/4']), ('购物车页', ['/5'])]]
    calls = []

    async def image(payload, request):
        calls.append(payload.page_ids)
        await asyncio.sleep(.01)
        if len(calls) == 2:
            raise module.HTTPException(502, '模拟失败')
        return module.save_artifact(payload.project_id, payload.page_id, pixel(), '', 'model', {'page_ids': payload.page_ids})

    async def text(messages, request):
        body = json.loads(messages[1]['content'])
        if 'structure' in body:
            return json.dumps({'pages': pages})
        if 'chunks' in body:
            return json.dumps({'observations': [{'ref': c['ref'], 'purpose': '商品'} for c in body['chunks']]})
        if 'modules' in body:
            return json.dumps({'summary': '商品', 'image_plan': [rows[0]]} if 'task' in body else rows)
        return '设计说明'

    with tempfile.TemporaryDirectory() as tmp, patch.object(module.settings, 'allowed_project_roots', tmp), patch.object(module.settings, 'data_dir', Path(tmp) / 'data'), patch.object(module, 'generate_design', image), patch.object(module, 'chat', text), TestClient(module.app) as client:
        source = Path(tmp) / 'source'
        source.mkdir()
        for i, title in enumerate(names):
            directory = source / str(i)
            directory.mkdir()
            (directory / 'index.html').write_text(f'<main>{title}</main>')
        pid = client.post('/api/projects', json={'path': str(source)}).json()['id']
        a = client.post('/api/analyze', json={'project_id': pid}).json()
        assert a['module_count'] == 6 and len(a['image_plan']) == 3
        assert not calls
        groups = [row['page_ids'] for row in a['image_plan']]
        url = f'/api/projects/{pid}/image-plan'
        # Restore an already confirmed grouped plan, never infer selection from /run.
        saved = module.project_record(pid)
        for page in saved['pages']:
            page['selected'] = True
        saved['analysis'].update(inventory_confirmed=True, confirmed_page_ids=[p['id'] for p in saved['pages']])
        module.store(pid, {'pages': saved['pages'], 'analysis': saved['analysis']})
        body = {'plan_id': a['plan_id']}
        assert client.post(url + '/run', json={'plan_id': 'stale'}).status_code == 409

        def wait():
            for _ in range(100):
                state = client.get(url + '/status').json()
                if state['status'] in ('failed', 'done'):
                    return state
                time.sleep(.01)
            raise AssertionError('任务未完成')

        assert client.post(url + '/run', json=body).status_code == 202
        assert client.post(url + '/run', json=body).status_code == 202
        first = wait()
        assert first['status'] == 'failed' and set(first['completed']) == {'0'}
        assert calls == groups[:2]
        restarted = client.post(url + '/run', json=body | {'retry': True}).json()
        assert restarted['run_id'] != first['run_id']
        assert restarted['completed'] == first['completed']
        assert wait()['status'] == 'done' and calls == groups[:2] + groups[1:]


def test_reject_unknown_missing_duplicate_and_empty_groups():
    scoped = {'/a': {'id': 'a'}, '/b': {'id': 'b'}}
    for paths in (['/a'], ['/a', '/c'], ['/a', '/a', '/b'], []):
        assert module.normalize_image_plan([{'title': '页面', 'reason': '同一任务', 'paths': paths}], scoped) is None


def test_plan_resume_requires_verified_recoverable_artifact(tmp_path, monkeypatch):
    monkeypatch.setattr(module.settings, 'data_dir', tmp_path / 'data')
    project_id = 'integrity-check'
    artifact_dir = tmp_path / 'data' / 'projects' / project_id
    artifact_dir.mkdir(parents=True)
    (artifact_dir / 'broken.png').write_bytes(b'not an image')
    project = {
        'analysis': {'design_brief': '共享规则'},
        'pages': [{'id': 'page', 'document': '文档'}],
        'artifacts': [{'id': 'artifact', 'page_id': 'page', 'filename': 'broken.png',
                       'brief_revision': module.brief_revision({'id': 'page', 'document': '文档'}, '共享规则')}],
    }
    plan = [{'page_ids': ['page']}]
    previous = {'completed': {'0': 'artifact'}, 'verified_entries': {
        '0': {'artifact_id': 'artifact', 'filename': 'broken.png', 'sha256': module.sha256(b'not an image').hexdigest(),
              'page_ids': ['page']},
    }}
    assert module.plan_completed(project_id, project, plan, previous) == {}
    assert module.plan_completed(project_id, project, plan, {'completed': {'0': 'artifact'}}) == {}


def test_unknown_send_history_from_same_parent_batch_rejects_before_model_call(monkeypatch):
    project = {
        'source_mode': 'scratch',
        'pages': [{'id': 'page', 'title': '页面', 'selected': True, 'document': '文档'}],
        'analysis': {
            'plan_id': 'plan', 'plan_version': 'version', 'scope_version': 'scope',
            'inventory_confirmed': True, 'confirmed_page_ids': ['page'],
            'image_plan': [{'title': '页面', 'page_ids': ['page'], 'reason': '测试'}],
        },
        'plan_run_history': {
            'parent': {'parent_batch_id': 'parent', 'plan_id': 'plan', 'batch_page_ids': ['page'],
                       'send_history': {'0': {'status': 'unknown'}}},
        },
    }
    current = {'parent_batch_id': 'parent', 'plan_id': 'plan', 'batch_page_ids': ['page'],
               'status': 'failed', 'send_history': {}}
    calls = []
    monkeypatch.setattr(module, 'project_record', lambda project_id: project)
    monkeypatch.setattr(module, 'reconcile_plan', lambda project_id, run: current)
    monkeypatch.setattr(module, 'jobs', type('Jobs', (), {'start': lambda *args: calls.append(args)})())
    with pytest.raises(module.HTTPException) as error:
        module.start_checked_plan('project', module.PlanRunInput(plan_id='plan', selected_page_ids=['page'], retry=True), None)
    assert error.value.status_code == 409
    assert calls == []
