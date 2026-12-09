import asyncio
import json
import tempfile
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from frontloom import app as module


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
        return {'id': f'image-{len(calls)}'}

    with tempfile.TemporaryDirectory() as tmp, patch.object(module.settings, 'allowed_project_roots', tmp), patch.object(module.settings, 'data_dir', Path(tmp) / 'data'), patch.object(module, 'generate_design', image), patch.object(module, 'chat', AsyncMock(side_effect=[json.dumps({'pages': pages, 'image_plan': [rows[0]]}), json.dumps(rows)] + ['设计说明'] * 7)), TestClient(module.app) as client:
        (Path(tmp) / 'index.html').write_text('<main>商品</main>')
        pid = client.post('/api/projects', json={'path': tmp}).json()['id']
        a = client.post('/api/analyze', json={'project_id': pid}).json()
        assert a['module_count'] == 6 and len(a['image_plan']) == 3
        assert not calls
        groups = [row['page_ids'] for row in a['image_plan']]
        url = f'/api/projects/{pid}/image-plan'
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
        assert first['status'] == 'failed' and set(first['completed']) == {'0', '2'}
        assert calls == groups
        assert client.post(url + '/run', json=body | {'retry': True}).status_code == 202
        assert wait()['status'] == 'done' and calls == groups + [groups[1]]


def test_reject_unknown_missing_duplicate_and_empty_groups():
    scoped = {'/a': {'id': 'a'}, '/b': {'id': 'b'}}
    for paths in (['/a'], ['/a', '/c'], ['/a', '/a', '/b'], []):
        assert module.normalize_image_plan([{'title': '页面', 'reason': '同一任务', 'paths': paths}], scoped) is None
