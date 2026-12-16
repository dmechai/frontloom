import asyncio
import json
import tempfile
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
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
        existing_ids = {item['id'] for item in module.project_record(pid)['artifacts']}
        rebuilt = client.post(url, json={'selected_page_ids': [p['id'] for p in module.project_record(pid)['pages']], 'regenerate_all': True})
        assert rebuilt.status_code == 200
        assert all(not row['skip'] for row in rebuilt.json()['image_plan'])
        body = {'plan_id': rebuilt.json()['plan_id'], 'selected_page_ids': [p['id'] for p in module.project_record(pid)['pages']]}
        assert client.post(url + '/run', json=body).status_code == 202
        assert wait()['status'] == 'done'
        final_ids = {item['id'] for item in module.project_record(pid)['artifacts']}
        assert existing_ids <= final_ids
        assert calls[-6:] == [[page['id']] for page in module.project_record(pid)['pages']]



def test_reject_unknown_missing_duplicate_and_empty_groups():
    scoped = {'/a': {'id': 'a'}, '/b': {'id': 'b'}}
    for paths in (['/a'], ['/a', '/c'], ['/a', '/a', '/b'], []):
        assert module.normalize_image_plan([{'title': '页面', 'reason': '同一任务', 'paths': paths}], scoped) is None
