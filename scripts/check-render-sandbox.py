"""在空闲的独立渲染容器内执行，验证双层沙箱及真实页面体检。"""
import base64
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

URL = 'http://127.0.0.1:8090'


def check(width, *, workspace=False):
    files = {'index.html': f'<main style="width:{width}%">Render check</main>'}
    if workspace:
        files = {'index.html': '''<body data-workspace-stage="inventory" data-project-connected="true">
        <section id="pagesPanel" style="display:grid; grid-template-columns:16% 1fr">
        <aside hidden></aside><div class="briefs-main">Inventory content</div></section></body>'''}
    digest = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    payload = dict(files=files, entries=['index.html#inventory'] if workspace else list(files),
                   candidate_sha256=digest, capture=True, workspace=workspace)
    headers = {'Content-Type': 'application/json'}
    if token := os.getenv('RENDER_SERVICE_TOKEN'):
        headers['Authorization'] = f'Bearer {token}'
    request = Request(URL + '/v1/check', json.dumps(payload).encode(), headers)
    with urlopen(request, timeout=90) as response:
        return json.load(response)


def processes():
    for path in Path('/proc').glob('[0-9]*/cmdline'):
        try:
            args = path.read_bytes().replace(b'\0', b' ').split()
            if not args or not args[0].endswith(b'/headless_shell'):
                continue
            status = dict(line.split(':', 1) for line in (path.parent / 'status').read_text().splitlines())
        except (FileNotFoundError, ProcessLookupError):
            continue
        assert b'--no-sandbox' not in args and b'--disable-seccomp-filter-sandbox' not in args
        if b'--remote-debugging-pipe' in args and not any(a.startswith(b'--type=') for a in args):
            yield 'browser', int(status['Seccomp_filters'])
        if b'--type=renderer' in args and len(status['NSpid'].split()) > 1:
            yield 'renderer', int(status['Seccomp_filters'])


if not __debug__:
    raise RuntimeError('验收脚本需要启用 Python 断言')
assert (os.getuid(), os.getgid()) == (1001, 1001)
for path in ('/health', '/healthz'):
    with urlopen(URL + path, timeout=3) as response:
        assert json.load(response)['status'] == 'ok'
with ThreadPoolExecutor(1) as pool:
    task = pool.submit(check, 100)
    observed = {}
    while not task.done():
        for role, count in processes():
            observed[role] = max(observed.get(role, 0), count)
        time.sleep(0.1)
    normal = task.result()
assert normal['status'] == 'passed' and len(normal['checked']) == 5
assert observed['renderer'] > observed['browser'] >= 1, observed
narrow = check(16)
assert narrow['status'] == 'blocked' and any(i['kind'] == 'narrow_primary' for i in narrow['issues'])
inventory = check(16, workspace=True)
assert any(i['kind'] == 'narrow_primary' and i['viewport']['width'] == 1024 for i in inventory['issues'])
for report in (normal, narrow, inventory):
    assert {r['viewport']['width'] for r in report['checked'] if 'png' in r} == {390, 1023, 1024, 1025, 1440}
    for row in report['checked']:
        assert 'regions' in row and 'controls' in row
        png = base64.b64decode(row['png'], validate=True)
        assert png.startswith(b'\x89PNG\r\n\x1a\n')
        assert int.from_bytes(png[16:20], 'big') == row['viewport']['width']
        assert int.from_bytes(png[20:24], 'big') == row['viewport']['height']
print('五视口截图与结构摘要正常，16% 窄栏拦截，进程 seccomp 过滤器数', observed)
