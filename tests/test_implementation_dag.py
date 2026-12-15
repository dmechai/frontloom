import hashlib
import json

from frontloom import implementation_excerpt as excerpt
from frontloom import implementation_html as html
from frontloom import implementation_sources as sources


def test_excerpt_locations_preserve_source_and_disambiguate_repeated_text():
    original = "// home\nconst label = 'shared';\n// target\nconst label = 'shared';\n"
    page = {'id': 'orders', 'path': '/#orders'}
    html_source = '<main><section id="orders">Orders</section><section id="billing">Billing</section></main>'
    rendered, mode, spans = html.html_page_excerpt_with_spans(html_source, page)
    assert mode == 'target'
    assert all(0 <= start < stop <= len(html_source) for start, stop in spans)
    assert all(html_source[start:stop] in html_source for start, stop in spans)
    assert all(segment in html_source for segment in excerpt.split_excerpt_segments(rendered))

    target_start = original.index("const label", original.index('// target'))
    target_span = (target_start, target_start + len("const label = 'shared';"))
    result = json.dumps({'edits': [{
        'path': 'app.js', 'old': "const label = 'shared';", 'new': "const label = 'orders';",
    }]})
    changes, canonical = sources.resolve_model_edits(
        result, {'app.js': original}, excerpt_spans={'app.js': [target_span]},
    )
    expected = original[:target_start] + "const label = 'orders';" + original[target_start + len("const label = 'shared';"):]
    assert changes['app.js'] == expected
    assert len(canonical) == 1 and canonical[0]['op'] == 'replace'
    assert 'target' in canonical[0]['old']


def test_css_and_js_excerpt_spans_are_verbatim():
    page = {'id': 'orders', 'path': '/#orders'}
    html_source = '<section id="orders" class="orders-card">Orders</section>'
    css_source = ':root { --brand: green; }\n.orders-card { color: var(--brand); }\n' + ''.join(
        f'.unrelated-{index} {{ padding: {index}px; }}\n' for index in range(700)
    )
    css_excerpt, css_mode, css_spans = excerpt.css_page_excerpt_with_spans(
        css_source, page, [html_source], [], [],
    )
    assert css_mode == 'target'
    assert all(css_source[start:stop] in css_source for start, stop in css_spans)
    assert all(segment in css_source for segment in excerpt.split_excerpt_segments(css_excerpt))

    js_source = "function renderOrders() { return document.getElementById('orders'); }\n" + ''.join(
        f"function unrelatedPage{index}() {{ return 'other-{index}'; }}\n" for index in range(700)
    )
    js_excerpt, js_mode, js_spans = excerpt.js_page_excerpt_with_spans(
        js_source, page, [html_source], 'shared.js',
    )
    assert js_mode == 'target'
    assert all(js_source[start:stop] in js_source for start, stop in js_spans)
    assert all(segment in js_source for segment in excerpt.split_excerpt_segments(js_excerpt))
    assert 'function renderOrders()' in js_excerpt
    assert 'unrelatedPage350' not in js_excerpt


def test_two_megabyte_sources_safely_use_full_fallback():
    huge = 'x' * 2_000_000
    page = {'id': 'target', 'path': '/#target'}

    html_excerpt, html_mode, html_spans = html.html_page_excerpt_with_spans(
        huge, page,
    )
    assert html_mode == 'full_fallback'
    assert html_excerpt == huge and html_spans == [(0, len(huge))]
    assert html.html_page_region(huge, page) == ('fallback', [(0, len(huge))])

    css_excerpt, css_mode, css_spans = excerpt.css_page_excerpt_with_spans(
        huge, page, [], [], [],
    )
    assert css_mode == 'full_fallback'
    assert css_excerpt == huge and css_spans == [(0, len(huge))]

    js_excerpt, js_mode, js_spans = excerpt.js_page_excerpt_with_spans(
        huge, page, [], 'shared.js',
    )
    assert js_mode == 'full_fallback'
    assert js_excerpt == huge and js_spans == [(0, len(huge))]


def test_append_chunks_merge_by_page_order_not_completion_order(tmp_path):
    source_text = 'const ready = true;\n'
    file = tmp_path / 'app.js'
    file.write_text(source_text, encoding='utf-8')
    name = 'app.js'
    original_hash = hashlib.sha256(source_text.encode()).hexdigest()
    full_sources = {name: source_text}
    full_originals = {name: source_text}
    full_bases = {name: source_text}
    staged = {name: source_text}
    staged_appends = {}
    modified_spans = {}

    # Simulate tasks completing in order 2, 0, 1; materialized output must remain 0, 1, 2.
    for page_index in (2, 0, 1):
        sources.merge_page_edits_transactionally(
            [{'path': name, 'op': 'append', 'new': f'function page{page_index}() {{ return {page_index}; }}'}],
            root=tmp_path,
            source_hashes={name: original_hash},
            full_sources=full_sources,
            full_originals=full_originals,
            staged=staged,
            modified_spans=modified_spans,
            page_index=page_index,
            full_bases=full_bases,
            staged_appends=staged_appends,
        )
    final = full_sources[name]
    assert final.index('function page0') < final.index('function page1') < final.index('function page2')
    assert staged[name] == final


def test_parse_caches_are_plan_local_and_do_not_share_mutable_state():
    first_plan = excerpt.ExcerptParseCache()
    second_plan = excerpt.ExcerptParseCache()
    source = 'const one = 1;\nconst two = 2;\n'
    parsed = excerpt.parse_js_statements(source, parse_cache=first_plan)

    assert parsed is not None
    assert first_plan.get('js', source)[0] is True
    assert second_plan.get('js', source)[0] is False
    assert excerpt.parse_js_statements(source, parse_cache=second_plan) == parsed
