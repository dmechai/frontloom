import asyncio
import json
import logging
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from frontloom import app


def test_page_only_context_can_include_shared_sources_without_widening_edit_scope():
    from frontloom.implementation_sources import resolve_page_model_edits

    page = {"id": "orders", "path": "/orders.html", "evidence": ["orders.html", "shared.css", "shared.js"]}
    source = {
        "orders.html": '<!doctype html><main id="orders"><h1>Orders</h1></main>',
        "shared.css": '.button { color: red; }',
        "shared.js": 'function submitOrder() { return true; }',
    }
    owners = {"orders.html": {"orders"}, "shared.css": {"orders", "billing"}, "shared.js": {"orders", "billing"}}
    readonly = {name: source[name] for name in ("shared.css", "shared.js")}
    request_context = app.page_implementation_context(
        {"orders.html": source["orders.html"], **readonly}, page, owners, selected_page_count=2,
    )
    assert request_context["shared.css"] == source["shared.css"]
    assert request_context["shared.js"] == source["shared.js"]
    writable = {"orders.html": source["orders.html"]}
    html_output = json.dumps({"edits": [{"path": "orders.html", "old": "Orders", "new": "Orders home"}]})
    changes, *_ = resolve_page_model_edits(html_output, writable, page["id"], {"orders.html"})
    assert changes == {"orders.html": "<!doctype html><main id=\"orders\"><h1>Orders home</h1></main>"}
    shared_output = json.dumps({"edits": [{"path": "shared.css", "op": "append", "new": '.button { color: blue; }'}]})
    with pytest.raises(ValueError, match="path is not in supplied source"):
        resolve_page_model_edits(shared_output, writable, page["id"], {"orders.html"})


def test_page_only_context_rejects_missing_dependency():
    from frontloom.implementation_sources import page_implementation_paths

    page = {"id": "orders", "title": "Orders", "evidence": ["orders.html", "missing.css"]}
    with pytest.raises(app.HTTPException) as exc:
        page_implementation_paths({"orders.html": "<main>Orders</main>"}, page, {},
                                 inventory_paths={"orders.html"})
    assert exc.value.status_code == 422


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
    assert context['ordinary.html'] == html
    assert len(context['page.js']) <= app.MAX_JS_CONTEXT_CHARS + 64
    assert 'source continues' in context['page.js']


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


def test_css_page_excerpt_keeps_tokens_base_rules_matched_selectors_and_keyframes():
    from frontloom.implementation_excerpt import css_page_excerpt

    padding_rules = "\n".join(f".unrelated-widget-{i} {{ padding: {i}px; color: #333; }}" for i in range(600))
    css = (
        '@import url("https://example.invalid/fonts.css");\n'
        ":root { --brand: #159b68; --surface: #fbfbf8; }\n"
        "@font-face { font-family: 'Brand'; src: local('Brand'); }\n"
        "body { margin: 0; color: var(--brand); }\n"
        ".orders-card { animation: fadeSlide 200ms ease; }\n"
        ".orders-card .dynamic-pill { background: var(--surface); }\n"
        "@keyframes fadeSlide { from { opacity: 0; } to { opacity: 1; } }\n"
        "@keyframes unusedSpin { from { transform: rotate(0); } to { transform: rotate(360deg); } }\n"
        "@media (prefers-reduced-motion: reduce) { * { animation: none !important; } }\n"
        "@media (max-width: 720px) {\n"
        "  .orders-card { padding: 12px; }\n"
        + "\n".join(f"  .other-mobile-{i} {{ margin: {i}px; }}" for i in range(120))
        + "\n}\n"
        + padding_rules
    )
    page = {"id": "orders", "path": "/#orders", "document": "保留 #ordersHeader 样式"}
    html_text = '<section id="orders"><header id="ordersHeader"></header><div class="orders-card">Orders</div></section>'
    js_text = "row.className = active ? 'dynamic-pill' : 'idle';"
    excerpt, mode = css_page_excerpt(css, page, [html_text], [js_text])
    assert mode == "target"
    assert len(excerpt) < len(css) * 0.25
    assert "@import" in excerpt
    assert "--brand: #159b68" in excerpt
    assert "@font-face" in excerpt
    assert "body { margin: 0; color: var(--brand); }" in excerpt
    assert ".orders-card { animation: fadeSlide 200ms ease; }" in excerpt
    assert ".orders-card .dynamic-pill" in excerpt
    assert "@keyframes fadeSlide" in excerpt
    assert "unusedSpin" not in excerpt
    assert "prefers-reduced-motion" in excerpt
    assert ".orders-card { padding: 12px; }" in excerpt
    assert ".unrelated-widget-100" not in excerpt
    assert ".other-mobile-50" not in excerpt
    # Verbatim match check against full source
    updated = app.apply_implementation_source_edit(css, ".orders-card { padding: 12px; }", ".orders-card { padding: 16px; }")
    assert ".orders-card { padding: 16px; }" in updated

    # Unbalanced / malformed CSS falls back safely to full text
    broken_excerpt, broken_mode = css_page_excerpt("C" * 30_000, page, [html_text], [js_text])
    assert broken_mode == "full_fallback" and broken_excerpt == "C" * 30_000


def test_shared_js_excerpt_only_scopes_multi_page_shared_files():
    filler = "\n".join(
        f"function unrelatedPageHandler{i}() {{ const el = document.getElementById('other-{i}'); return el ? '{'x'*80}' : ''; }}"
        for i in range(240)
    )
    shared_js = (
        "import {api} from './core.js';\n"
        "const sharedState = {ready: true};\n"
        "function helperFormat(v) { return String(v).trim(); }\n"
        "function renderOrders() { const el = document.getElementById('ordersRoot'); el.textContent = helperFormat(sharedState.ready); }\n"
        + filler
        + "\nexport {renderOrders};\n"
    )
    pages = [
        {"id": "orders", "path": "/#orders", "evidence": ["index.html", "shared.js"]},
        {"id": "billing", "path": "/#billing", "evidence": ["index.html", "shared.js"]},
    ]
    source = {
        "index.html": '<section id="orders"><div id="ordersRoot"></div></section><section id="billing"><div id="billingRoot"></div></section>',
        "shared.js": shared_js,
    }
    owners = app.implementation_source_owners(source, pages)
    ctx_multi = app.page_implementation_context(source, pages[0], owners, selected_page_count=2)
    assert len(ctx_multi["shared.js"]) < len(shared_js) * 0.25
    assert "import {api}" in ctx_multi["shared.js"]
    assert "function renderOrders()" in ctx_multi["shared.js"]
    assert "function helperFormat(v)" in ctx_multi["shared.js"]
    assert "export {renderOrders};" in ctx_multi["shared.js"]
    assert "unrelatedPageHandler120" not in ctx_multi["shared.js"]

    # Single-page large scripts are also bounded; page-specific ownership must not bypass the budget.
    ctx_single = app.page_implementation_context(source, pages[0], {"shared.js": {"orders"}}, selected_page_count=1)
    assert len(ctx_single["shared.js"]) <= app.MAX_JS_CONTEXT_CHARS + 64
    assert "function renderOrders()" in ctx_single["shared.js"]
    assert "unrelatedPageHandler120" not in ctx_single["shared.js"]


def test_low_ratio_high_absolute_js_context_is_bounded_in_single_and_multi_page_modes():
    from frontloom.implementation_excerpt import MAX_JS_CONTEXT_CHARS, js_page_excerpt_with_spans
    from frontloom.implementation_sources import page_implementation_context_with_spans

    orders = "\n".join(
        f"function ordersHandler{i}() {{ const el = document.getElementById('ordersRoot'); return el ? '{'o' * 125}' : ''; }}"
        for i in range(100)
    )
    billing = "\n".join(
        f"function billingHandler{i}() {{ const el = document.getElementById('billingRoot'); return el ? '{'b' * 125}' : ''; }}"
        for i in range(100)
    )
    shared_js = orders + "\n" + billing
    assert len(shared_js) > 33_000
    page = {"id": "orders", "path": "/#orders", "evidence": ["index.html", "shared.js"]}
    pages = [page, {"id": "billing", "path": "/#billing", "evidence": ["index.html", "shared.js"]}]
    source = {
        "index.html": '<main id="ordersRoot"></main>',
        "shared.js": shared_js,
    }
    owners = app.implementation_source_owners(source, pages)

    for count, selected_owners in ((1, {"shared.js": {"orders"}}), (2, owners)):
        context, spans = page_implementation_context_with_spans(
            source, page, selected_owners, selected_page_count=count
        )
        excerpt = context["shared.js"]
        assert sum(end - start for start, end in spans["shared.js"]) <= MAX_JS_CONTEXT_CHARS
        assert "billingHandler" not in excerpt

    # High-ratio targets are bounded by the same absolute source budget.
    high_ratio_source = "\n".join(
        f"function ordersHandler{i}() {{ const el = document.getElementById('ordersRoot'); return el; }}"
        for i in range(120)
    )
    high_excerpt, _, high_spans = js_page_excerpt_with_spans(
        high_ratio_source, page, [source["index.html"]], "shared.js"
    )
    assert sum(end - start for start, end in high_spans) <= MAX_JS_CONTEXT_CHARS
    assert len(high_excerpt) >= sum(end - start for start, end in high_spans)

def test_apply_model_edits_rejects_omitted_markers():
    source = {"style.css": ".a { color: red; }\n.b { color: blue; }\n"}
    with pytest.raises(ValueError, match="excerpt separator"):
        app.apply_model_edits(
            json.dumps({"edits": [{"path": "style.css", "old": ".a { color: red; }\n/* omitted */\n.b { color: blue; }", "new": ".a {}"}]}),
            source,
        )
    with pytest.raises(ValueError, match="excerpt separator"):
        app.apply_model_edits(
            json.dumps({"edits": [{"path": "style.css", "old": ".a { color: red; }", "new": ".a {}\n<!-- omitted -->"}]}),
            source,
        )


def test_workspace_css_excerpt_reduces_context_while_keeping_tokens_and_page_rules():
    root = Path(app.__file__).parents[1]
    static = root / "frontloom/static"
    source = {
        "frontloom/static/index.html": (static / "index.html").read_text(encoding="utf-8"),
        "frontloom/static/style.css": (static / "style.css").read_text(encoding="utf-8"),
        "frontloom/static/delivery.js": (static / "delivery.js").read_text(encoding="utf-8"),
    }
    page = {"id": "impl", "path": "/#implementation", "evidence": list(source)}
    ctx = app.page_implementation_context(source, page)
    assert len(ctx["frontloom/static/style.css"]) < len(source["frontloom/static/style.css"]) * 0.45
    assert ":root{" in ctx["frontloom/static/style.css"]
    assert ".handoff-card" in ctx["frontloom/static/style.css"] or "#implementationReview" in ctx["frontloom/static/style.css"]


def test_implementation_polling_interactions():
    subprocess.run(["node", str(Path(__file__).with_name("implementation-polling.cjs"))], check=True, timeout=15)
