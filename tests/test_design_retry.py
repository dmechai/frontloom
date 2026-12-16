import asyncio
from io import BytesIO
from pathlib import Path
import re
import subprocess
from unittest.mock import patch

import httpx
import pytest

from frontloom import app


@pytest.mark.parametrize('status', [502, 503, 504])
def test_image_retry_replays_reference_once(status):
    image = BytesIO(b'reference')
    states = iter([status, 200])

    async def respond(*args, files, **kwargs):
        assert files['image'][1].read() == b'reference'
        return httpx.Response(next(states))

    with patch.object(httpx.AsyncClient, 'request', side_effect=respond) as request, patch.object(asyncio, 'sleep') as sleep:
        result = asyncio.run(app.request_design_image('https://example.com/images/edits', files={'image': ('ref.png', image, 'image/png')}))
        assert result.status_code == 200
        assert request.await_count == 2
        sleep.assert_awaited_once_with(45)


def test_image_retry_honors_429_cooldown():
    responses = iter([httpx.Response(429, headers={'Retry-After': '12'}), httpx.Response(200)])
    with patch.object(httpx.AsyncClient, 'request', side_effect=lambda *args, **kwargs: next(responses)) as request, patch.object(asyncio, 'sleep') as sleep:
        result = asyncio.run(app.request_design_image('https://example.com/images/generations', json={}))
    assert result.status_code == 200
    assert request.await_count == 2
    sleep.assert_awaited_once_with(12)


@pytest.mark.parametrize('status, attempts', [(502, 2), (503, 2), (504, 2), (400, 1), (401, 1), (403, 1), (429, 3), (500, 1)])
def test_image_retry_limit(status, attempts):
    with patch.object(httpx.AsyncClient, 'request', return_value=httpx.Response(status)) as request, patch.object(asyncio, 'sleep') as sleep:
        diagnostics = {}
        with pytest.raises(app.HTTPException) as error:
            asyncio.run(app.request_design_image('https://example.com/images/generations', json={}, diagnostics=diagnostics))
        assert [row['status'] for row in diagnostics['attempts']] == [status] * attempts
        if status == 429:
            assert error.value.status_code == 429
            assert '过于频繁' in error.value.detail
        else:
            assert not re.search(r'HTTP|\d{3}|endpoint', error.value.detail)
        assert request.await_count == attempts
        assert sleep.await_count == attempts - 1


@pytest.mark.parametrize('failure', [httpx.ConnectError('refused'), httpx.ConnectTimeout('timeout')])
def test_image_transport_failure_is_not_upstream_504(failure):
    with patch.object(httpx.AsyncClient, 'request', side_effect=failure) as request, patch.object(asyncio, 'sleep') as sleep:
        with pytest.raises(app.HTTPException) as error:
            asyncio.run(app.request_design_image('https://example.com/images/generations', json={}))
        assert '连接' in error.value.detail
        request.assert_awaited_once()
        sleep.assert_not_awaited()


def test_design_failure_next_to_retry():
    static = Path(app.__file__).parent / 'static'
    html = (static / 'index.html').read_text()
    assert re.search(r'<p id="designBatchFailure"[^>]*></p>\s*<button [^>]*id="batchDesign"[^>]*designBatchFailure', html)
    assert re.search(r'id="designOperationError"[^>]*></p>\s*<span id="designSingleRetry"', html)
    script = (static / 'design.js').read_text()
    render = script[script.index('function designFailureMessage'):script.index("$('batchDesign').onclick")]
    task = script[script.index('function markWorkingDesignPage'):script.index('function startDesignJob')]
    core = (static / 'core.js').read_text()
    errors = core[core.index('class UserError'):core.index('async function api(')]
    subprocess.run(['node', '-e', errors + render + task + r'''
const assert = require('node:assert/strict');
const tr = zh => zh, page = {id:'a', title:'项目接入', selected:true, document:'ok'};
const ws = {project:{id:'project', pages:[page], analysis:{design_brief:'ok'}, plan_run:{
  status:'failed', step:'image', current:2, total:7, completed:{0:'done'}, page_id:'a', failure_reason:'HTTP 502'
}}};
const elements = {}, node = () => ({dataset:{}, children:[], classList:{remove(){}},
    setAttribute(){}, closest(){return this}, querySelectorAll(){return []},
    append(...children){this.children.push(...children)}, replaceChildren(...children){this.children=children}});
const $ = id => elements[id] ??= node(), document = {}, designFailures = new Map();
const views = {delivery:{implementationText(id, text){$(id).textContent=text}}, workspace:{serverModelConfigured:()=>true}};
const pageDesigns = () => [], imagePlanFor = () => [], planActive = () => false, imageBlock = () => '',
      hasCurrentDesign = () => false, relayReady = () => true;
renderCoverage();
assert.match($('designBatchFailure').textContent, /项目接入.*1\/7.*图片模型.*稍后重试/);
assert.doesNotMatch($('designBatchFailure').textContent, /HTTP|502/);
assert.equal($('batchDesign').hidden, false);
assert.equal($('batchDesign').textContent, '重试未完成的图');
ws.project.plan_run = null;
renderCoverage();
assert.equal($('designBatchFailure').textContent, '');
$('designTarget').value = page.id;
designFailures.set(page.id, {reason:'HTTP 401', payload:{}});
renderDesignTask();
assert.match($('designOperationError').textContent, /项目接入.*0\/1.*授权.*图片模型/);
assert.doesNotMatch($('designOperationError').textContent, /HTTP|401/);
assert.equal($('designSingleRetry').children.length, 1);
assert.equal($('designFailureList').children.length, 1);
designFailures.clear();
renderDesignTask();
assert.equal($('designSingleRetry').children.length, 0);
assert.equal($('designOperationError').textContent, '');
'''], check=True)
