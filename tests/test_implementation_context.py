import asyncio
import json
import logging
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from frontloom import app


@pytest.mark.parametrize('anchor', ['id="orders"', 'class="active orders-view"', 'data-route="/orders"'])
def test_html_prompt_keeps_exact_ranges_and_shared_state(tmp_path, anchor):
    target = f'<section {anchor}>\r\n<section>订单</section></section>'
    shared = ['<style>.a{}</style>', '<script>window.state = {}</script>',
              '<div data-global-state>shared</div>', '<link rel="stylesheet" href="base.css">']
    html = ''.join(shared) + target + '<section id="preorders">' + 'X' * 25000 + '</section>'
    files = {'index.html': html, 'page.js': 'j' * 22000, 'ordinary.html': html}
    for path, text in files.items():
        (tmp_path / path).write_bytes(text.encode())
    page = {'id': 'uuid', 'path': 'index.html#/orders?lang=en', 'evidence': list(files)}
    source = app.implementation_sources(tmp_path, list(files), [page])
    context = app.page_implementation_context(source, page)
    assert source == files
    assert all(part in context['index.html'] for part in shared + [target])
    assert 'preorders' not in context['index.html']
    assert context['ordinary.html'] == html and context['page.js'] == files['page.js']


def test_named_spa_entry_without_evidence(tmp_path):
    page = {'id': 'uuid', 'path': '/app.html#/orders'}
    target = '<section id="orders">Orders</section>'
    (tmp_path / 'app.html').write_text(target + '<div>' + 'X' * 21000 + '</div>')
    source = app.implementation_sources(tmp_path, ['app.html'], [page])
    assert app.page_implementation_context(source, page)['app.html'] == target


def test_html_fallback_and_missing_anchor(caplog):
    caplog.set_level(logging.INFO, logger=app.__name__)
    page = {'id': 'missing'}
    source = '<html><!--' + 'X' * 22000 + '--><body><main>正文</main><script>state()</script></body></html>'
    excerpt = app.page_implementation_context({'index.html': source}, page)['index.html']
    assert '正文' in excerpt and 'state()' in excerpt and 'XXX' not in excerpt
    broken = source.replace('</main>', '')
    assert app.page_implementation_context({'index.html': broken}, page)['index.html'] == broken
    assert [json.loads(r.message)['mode'] for r in caplog.records if r.name == app.__name__] == ['body_fallback', 'full_fallback']


@pytest.mark.parametrize('route', ['setup', 'inventory', 'spec', 'design', 'implementation'])
def test_workspace_entry(route):
    html = Path(app.__file__).with_name('static').joinpath('index.html').read_text()
    excerpt = app.page_implementation_context({'index.html': html}, {'id': 'uuid', 'path': '/#' + route})['index.html']
    assert len(excerpt) < len(html) * .75
    assert '<link rel="stylesheet"' in excerpt and '<script type="module"' in excerpt


def test_stream_timing_retries_and_missing_milestones(caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger=app.__name__)
    monkeypatch.setattr(app.settings, 'isolate_browser_workspaces', False)
    calls = iter(['timeout', '524', 'success'])

    async def handler(request):
        outcome = next(calls)
        if outcome == 'timeout':
            raise httpx.ReadTimeout('timeout')
        if outcome == '524':
            return httpx.Response(524)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=(
            ': ping\n\nevent: message\ndata:  \n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'))

    async def run():
        app.implementation_task_context.set('task')
        app.implementation_page_context.set('page')
        app.implementation_attempt.set(2)
        app.implementation_request_number.set(0)
        client = httpx.AsyncClient
        with patch.object(app.httpx, 'AsyncClient', side_effect=lambda **kw: client(transport=httpx.MockTransport(handler), **kw)), \
             patch.object(app.asyncio, 'sleep', AsyncMock()):
            with pytest.raises(app.HTTPException):
                await app.relay_chat_with_retries('https://test.invalid', {}, {}, 'openai')
            result = await app.relay_chat_with_retries('https://test.invalid', {}, {}, 'openai')
            assert result.extensions['frontloom_streamed_text'] == 'ok'

    asyncio.run(run())
    events = [json.loads(r.message) for r in caplog.records if r.name == app.__name__]
    rows = [r for r in events if r['stage'] == 'model_stream_timing']
    assert [r['request_attempt'] for r in rows] == [1, 2, 3]
    assert all((r['task_id'], r['page_id'], r['attempt']) == ('task', 'page', 2) for r in rows)
    assert rows[0]['headers_ms'] is rows[0]['first_event_ms'] is None
    assert rows[1]['http_status'] == 524 and rows[1]['headers_ms'] >= 0 and rows[1]['first_event_ms'] is None
    assert 0 <= rows[2]['headers_ms'] <= rows[2]['first_event_ms'] <= rows[2]['elapsed_ms']
    assert sum(r['stage'] == 'model_first_event' for r in events) == 1
