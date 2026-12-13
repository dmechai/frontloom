"""Isolated Chrome regression fixture. Run with PYTHONPATH=. python tests/inventory_server.py PORT."""
import asyncio
import base64
import json
import sys
import tempfile
from pathlib import Path

import httpx
import uvicorn
from frontloom import app as m

sandbox = tempfile.TemporaryDirectory()
root = Path(sandbox.name)
m.settings.allowed_project_roots = str(root)
m.settings.data_dir = root / 'data'
m.settings.model_api_key = m.settings.image_model_api_key = 'fixture'
calls = []


@m.app.get('/fixture/{kind}')
def fixture(kind: str):
    if kind == 'log':
        return calls
    source = Path(tempfile.mkdtemp(dir=root))
    calls.clear()
    if kind == 'empty':
        (source / 'dynamic.js').write_text('function route(id){return "path" + id}')
    elif kind == 'spa':
        (source / 'index.html').write_text('<button>账户</button>')
        (source / 'account.js').write_text('function account(){return "账户"}')
    else:
        for i in range(7):
            folder = source / str(i)
            folder.mkdir()
            (folder / 'index.html').write_text(f'<title>页面{i}</title><main>商店{i}</main>')
    return str(source)


async def reply(messages, request):
    data = json.loads(messages[1]['content'])
    calls.append(list(data))
    await asyncio.sleep(.3)
    if 'structure' in data:
        return json.dumps({'pages': [{'path': f'/{i}', 'title': f'页面{i}'} for i in range(7)]})
    if 'chunks' in data:
        return json.dumps({'observations': [{'ref': c['ref'], 'purpose': '商品', 'shared_rules': ['蓝色导航']} for c in data['chunks']]})
    if 'modules' in data:
        rows = [{'title': f'页面{i}', 'reason': '商品', 'paths': [f'/{i}']} for i in range(7)]
        return json.dumps({'summary': '商品', 'image_plan': rows} if 'task' in data else rows)
    return '# 商店设计说明\n保留蓝色导航和商品名称。'


async def image(*args, **kwargs):
    from io import BytesIO
    from PIL import Image
    buf = BytesIO()
    Image.new('RGB', (64, 64), 'blue').save(buf, 'PNG')
    return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(buf.getvalue()).decode()}]}, request=httpx.Request('POST', 'http://localhost'))


m.chat = reply
m.relay_request = image
uvicorn.run(m.app, host='127.0.0.1', port=int(sys.argv[1]))
