import hashlib
import json
from copy import deepcopy
from pathlib import Path

import pytest

from frontloom import app
from frontloom import run_logs
from frontloom import implementation_excerpt as excerpt
from frontloom import implementation_html as html
from frontloom import implementation_sources as sources


def test_validation_failure_log_contains_only_sanitized_stage_and_category(monkeypatch):
    events = []
    monkeypatch.setattr(app, "implementation_log", lambda event, **fields: events.append((event, fields)))

    def reject(*args, **kwargs):
        raise sources.UnsafePresentation(422, "private source and model text")

    with pytest.raises(sources.UnsafePresentation):
        app.validate_with_diagnostic("merged_batch_validation", reject)
    with pytest.raises(app.HTTPException):
        app.validate_with_diagnostic("untrusted-stage", lambda: (_ for _ in ()).throw(
            app.HTTPException(409, "credential-bearing detail")))

    assert events == [
        ("validation_rejected", {"failure_stage": "merged_batch_validation", "failure_category": "unsafe_presentation"}),
        ("validation_rejected", {"failure_stage": "unknown_validation_stage", "failure_category": "version_conflict"}),
    ]
    assert "private source" not in repr(events) and "credential-bearing" not in repr(events)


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
    assert js_mode == 'budget_fallback'
    assert len(js_excerpt) <= excerpt.MAX_JS_CONTEXT_CHARS + 64
    assert js_spans[0][0] == 0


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


def test_uncertain_layout_is_deferred_to_browser_gate_but_not_static_mode(monkeypatch):
    monkeypatch.setattr(sources, '_layout_risk_rules', lambda *args, **kwargs: [
        ('#project:is([data-stage="setup"] #workspace)', 'unknown', '选择器作用对象无法确认')
    ])
    files = {'style.css': {'before': '', 'after': '.page { display: grid; }'}}
    result = sources.validate_implementation(files, defer_visibility=True)
    assert result['pending_render'][0]['kind'] == 'layout'
    with pytest.raises(sources.UnsafePresentation, match='作用对象无法确认'):
        sources.validate_implementation(files, defer_visibility=False)


def test_layout_validator_rejects_new_fragile_selectors_and_empty_columns():
    cases = [
        (".panel { color: red; }", ".panel:has(.child) { color: red; }"),
        (".panel { display: block; }", ".panel { display: contents; }"),
        (".layout { display: grid; }", ".layout { display: grid; grid-template-columns: 1fr 0; }"),
        (".layout { display: grid; }", ".layout { display: grid; } .empty-column { display: block; }"),
    ]
    for before, after in cases:
        with pytest.raises(Exception, match="不要新增"):
            sources.validate_implementation({"style.css": {"before": before, "after": after}})


def test_layout_validator_allows_existing_legacy_constructs():
    before = ".panel:has(.child) { display: contents; } .layout { grid-template-columns: minmax(0, 1fr) 1fr; }"
    result = sources.validate_implementation(
        {"style.css": {"before": before, "after": before + "\\n.panel { color: red; }"}}
    )
    assert result["checked"] == ["style.css"]


def test_layout_validator_rejects_new_narrow_fixed_content_tracks():
    before = ".recent-projects { display: grid; grid-template-columns: minmax(0, 1fr); }"
    after = ".recent-projects { display: grid; grid-template-columns: 32px 1fr; }"
    with pytest.raises(Exception, match="窄固定网格列"):
        sources.validate_implementation({"style.css": {"before": before, "after": after}})


def test_layout_validator_allows_content_sized_responsive_tracks():
    before = ".recent-projects { display: grid; grid-template-columns: 1fr; }"
    after = ".recent-projects { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }"
    result = sources.validate_implementation({"style.css": {"before": before, "after": after}})
    assert result["checked"] == ["style.css"]


def test_layout_validator_rejects_non_body_responsive_narrow_tracks_and_hidden_sidebar_incident():
    before = "#pagesPanel { display: block; } .briefs-sidebar { display: block; }"
    cases = [
        "#pagesPanel { display: grid; grid-template-columns: clamp(10rem, 16%, 13rem) minmax(0, 1fr); }",
        "#pagesPanel { display: grid; grid-template-columns: 12rem minmax(0, 1fr); }",
        "#pagesPanel { display: grid; grid-template-columns: 16% minmax(0, 1fr); }",
        ".workspace-panel { display: grid; grid-template-columns: minmax(8rem, 16%) 1fr; } .briefs-sidebar { display: none; }",
    ]
    for after in cases:
        with pytest.raises(Exception, match="窄|响应式"):
            sources.validate_implementation({"style.css": {"before": before, "after": after}})


def test_layout_validator_protects_script_referenced_dom_anchors():
    before = '<main id="app"><button data-action="save">Save</button></main>'
    after = '<main id="app"><button>Save</button></main>'
    context = {"index.html": before, "app.js": "document.querySelector('[data-action=save]').click();"}
    with pytest.raises(Exception, match="DOM 锚点"):
        sources.validate_implementation({"index.html": {"before": before, "after": after}}, source_context=context)


def test_setup_translation_contract_with_real_source_and_reader():
    static = Path(__file__).parents[1] / 'frontloom' / 'static'
    context = {p.name: p.read_text() for p in static.iterdir() if p.suffix in {'.html', '.js', '.css'}}
    html = context['index.html']
    value = 'Choose a source directory or start without code.'
    attr = f'data-en="{value}"'
    node = f'<p class="setup-intro-label" {attr}>选择源码目录，或从零设计。</p>'
    assert html.count(node) == 1

    def check(replacement, **other):
        return sources.validate_implementation({
            'index.html': {'before': html, 'after': html.replace(node, replacement)}, **other,
        }, source_context=context)

    translated = node.replace(value, 'Select a source folder or start from scratch.')
    assert check(translated)['checked'] == ['index.html']
    assert check('<svg></svg>' + node)['checked'] == ['index.html']
    for replacement, reason in [
        (node.replace(attr, ''), 'attribute_removed'), ('', 'node_missing_or_changed'),
        (node.replace(value, ' '), 'attribute_invalid'),
        ('<template>' + translated + '</template>', 'node_missing_or_changed'),
        (node.replace(attr, '') + '<span data-en="new">new</span>', 'attribute_removed'),
    ]:
        with pytest.raises(sources.UnsafePresentation, match=reason) as error:
            check(replacement)
        assert value not in error.value.detail and '选择源码' not in error.value.detail
    with pytest.raises(sources.UnsafePresentation, match='value_changed'):
        check(translated, **{'extra.css': {'before': '', 'after': f'[data-en="{value}"] {{color:red}}'}})


@pytest.mark.parametrize('dependency', [
    '[data-en="private translation"] {color:red}', '[data-en^="private"] {color:red}',
    'if (el.dataset.en === token) run()', 'use(el.dataset["en"])', 'use(el.getAttribute("data-en"))',
    'const {en} = el.dataset;', 'run(el.dataset[key]);',
])
def test_translation_value_dependencies_stay_protected(dependency):
    html = '<p data-en="private translation">提示</p>'
    context = {'app.js': 'el.textContent = tr(el.dataset.zh, el.dataset.en);\n' + dependency}
    with pytest.raises(sources.UnsafePresentation, match='value_changed') as error:
        sources.validate_implementation({'index.html': {'before': html, 'after': html.replace('private translation', 'new')}},
                                        source_context=context)
    assert 'private translation' not in error.value.detail


def test_translation_diagnostic_records_only_change_category(tmp_path):
    html = '<p data-en="private translation">私有内容</p>'
    context = {'app.js': 'el.textContent = tr(el.dataset.zh, el.dataset.en);'}
    with run_logs.span(tmp_path, '代码生成', 'project', 'workspace', 'page_attempt'):
        sources.validate_implementation({'index.html': {'before': html, 'after': html.replace('private translation', 'new')}},
                                        source_context=context)
    with pytest.raises(sources.UnsafePresentation):
        with run_logs.span(tmp_path, '代码生成', 'project', 'workspace', 'page_attempt'):
            sources.validate_implementation({'index.html': {'before': html, 'after': '<p>私有内容</p>'}}, source_context=context)
    records = [json.loads(line) for path in sorted(tmp_path.glob('*.jsonl')) for line in path.read_text().splitlines()]
    assert [row['anchor_diffs'][0]['change'] for row in records if row['event'] == 'finished'] == [
        'translation_only', 'attribute_removed']
    assert 'private translation' not in str(records) and '私有内容' not in str(records)


def test_duplicate_translation_and_business_anchor_are_not_waived():
    node = '<p data-en="same">提示</p>'
    html = node * 2 + '<button data-action="secret-action">Go</button>'
    context = {'app.js': 'el.textContent = tr(el.dataset.zh, el.dataset.en); run(el.dataset.action);'}
    for after in [html.replace(node, '', 1), html.replace('data-en="same"', '', 1),
                  html.replace('same', 'updated').replace('secret-action', 'other')]:
        with pytest.raises(sources.UnsafePresentation) as error:
            sources.validate_implementation({'index.html': {'before': html, 'after': after}}, source_context=context)
        assert 'secret-action' not in error.value.detail


def test_layout_rules_classify_real_objects_not_selector_substrings():
    pseudo_before = '''#workspace #project { display:grid; grid-template-columns:1fr 1fr;
      & .entry-options > button.workspace-control::before { content:""; position:absolute; width:22px; height:22px; }
    }'''
    assert sources.validate_implementation({'workspace-layout.css': {'before': '', 'after': pseudo_before}})['checked'] == ['workspace-layout.css']

    real_narrow = '#project .main-content { display:grid; grid-template-columns: 80px 1fr; }'
    with pytest.raises(sources.UnsafePresentation, match='窄固定网格列'):
        sources.validate_implementation({'style.css': {'before': '', 'after': real_narrow}})

    for uncertain in [
        '@media (max-width: 700px) { #project .main-content { width:80px; } }',
        '#project :is(.main-content,.sidebar) { width:80px; }',
        '#project { & :where(.main-content) { width:80px; } }',
    ]:
        with pytest.raises(sources.UnsafePresentation):
            sources.validate_implementation({'style.css': {'before': '', 'after': uncertain}})

    # Moving a 22px width onto the actual layout box is not covered by the pseudo-element case.
    actual_container = '#workspace #project .entry-options { width:22px; }'
    with pytest.raises(sources.UnsafePresentation):
        sources.validate_implementation({'style.css': {'before': '', 'after': actual_container}})
    with pytest.raises(sources.UnsafePresentation):
        sources.validate_implementation({'style.css': {'before': '', 'after': '#project #submitProject { display:none; }'}})


def test_layout_parser_does_not_treat_comments_or_strings_as_rules():
    css = '/* .main { width:20px } */ .card { content:"width: 20px;"; color:red; }'
    assert sources.validate_implementation({'style.css': {'before': '', 'after': css}})['checked'] == ['style.css']


def test_layout_validator_rejects_new_narrow_generic_container_and_global_layout_rules():
    cases = [
        (".container { width: auto; }", ".container { width: 72px; }"),
        ("", "body { display: grid; grid-template-columns: 1fr 1fr; }")
    ]
    for before, after in cases:
        with pytest.raises(Exception, match="窄固定|全局/通用容器"):
            sources.validate_implementation({"style.css": {"before": before, "after": after}})


def test_layout_validator_allows_scoped_responsive_layout():
    before = ".recent-projects { grid-template-columns: 1fr; }"
    after = ".home-page .recent-projects { grid-template-columns: repeat(2, minmax(0, 1fr)); }"
    result = sources.validate_implementation({"style.css": {"before": before, "after": after}})
    assert result["checked"] == ["style.css"]


def test_source_backed_design_prompt_requires_real_ui_structure():
    from frontloom.design_helpers import design_prompt
    base = {"pages": [{"id": "home", "title": "Home", "path": "/", "document": "Recent projects list"}],
            "analysis": {}}
    source_prompt = design_prompt(base | {"source_mode": "connected"}, "home", "")
    assert "Do not invent a sidebar" in source_prompt
    assert "actual controls/states" in source_prompt
    scratch_prompt = design_prompt(base | {"source_mode": "scratch"}, "home", "")
    assert "GREENFIELD DESIGN" in scratch_prompt
    assert "Do not invent a sidebar" not in scratch_prompt


def test_context_only_scripts_do_not_serialize_independent_panels():
    source = {'app.js': 'boot();', 'core.js': 'init();'}
    pages = [{'id': name, 'path': '/' + name} for name in ('orders', 'billing', 'home')]
    owners = sources.implementation_source_owners(source, pages)
    assert not owners
    paths = {p['id']: sources.page_implementation_paths(source, p, owners) for p in pages}
    assert all(set(names) == set(source) for names in paths.values())
    edges, _, _ = sources.build_page_conflict_dag(source, pages, paths, owners)
    assert edges == {0: [], 1: [], 2: []}
    # A single statement cannot be isolated. Only the two citing pages must wait.
    for page in pages[:2]:
        page['evidence'] = ['app.js']
    edges, deps, depth = sources.build_page_conflict_dag(source, pages, paths, owners)
    assert edges == {0: [1], 1: [], 2: []}
    assert deps[1] == {0} and depth == {0: 1, 1: 0, 2: 0}


def test_large_media_rule_keeps_exact_header_body_and_closing_spans():
    unrelated = ''.join(f'.other-{i} {{ padding: {i}px; }}\n' for i in range(500))
    target = '.orders-card { display: grid; }'
    text = '@media (max-width: 720px) {\n' + unrelated + target + '\n' + unrelated + '}'
    rendered, mode, spans = excerpt.css_page_excerpt_with_spans(
        text, {'id': 'orders'}, ['<div class="orders-card"></div>'], [],
    )
    assert mode == 'target' and len(spans) == 3
    assert target in rendered and '.other-' not in rendered
    assert rendered.startswith('@media') and rendered.endswith('}')
    assert excerpt.split_excerpt_segments(rendered) == [text[start:end] for start, end in spans]


def test_hint_line_selects_one_occurrence_or_reports_ambiguity():
    text = 'first();\nrun();\n' + '\n' * 38 + 'second();\nrun();\n'
    edit = {'path': 'app.js', 'old': 'run();', 'new': 'stop();', 'hint_line': 42}
    changes, canonical = sources.resolve_model_edits(json.dumps({'edits': [edit]}), {'app.js': text})
    assert changes['app.js'] == text.replace('second();\nrun();', 'second();\nstop();')
    assert text.count(canonical[0]['old']) == 1
    edit['hint_line'] = 22  # Both hits are inside the inclusive 20-line window.
    with pytest.raises(sources.EditMatchError) as exc:
        sources.resolve_model_edits(json.dumps({'edits': [edit]}), {'app.js': text})
    assert exc.value.kind == 'multiple_matches' and exc.value.candidate_lines == [2, 42]


def _transaction(tmp_path, name, text):
    (tmp_path / name).write_text(text)
    return dict(root=tmp_path, source_hashes={name: hashlib.sha256(text.encode()).hexdigest()},
                full_sources={}, full_originals={}, full_bases={}, staged={name: text},
                staged_appends={}, modified_spans={})


def test_overlap_guard_tracks_rebased_writes_after_snapshot(tmp_path):
    state = _transaction(tmp_path, 'index.html', '<main>one</main>')

    def replace(old, new, **kwargs):
        sources.merge_page_edits_transactionally(
            [{'path': 'index.html', 'old': old, 'new': new}], **state, **kwargs,
        )

    replace('<main>one', '<main>two')
    offsets = {'index.html': 1}
    replace('<main>', '<main>nested', check_original_overlap=False)
    # The original anchor still matches. The concurrent rebase must nevertheless be detected.
    with pytest.raises(sources.MergeConflictError, match='overlaps'):
        replace('<main>', '<main hidden>', span_offsets=offsets)
    assert state['staged']['index.html'] == '<main>nestedtwo</main>'
    replace('<main>', '<main hidden>', span_offsets={'index.html': 2})
    assert state['staged']['index.html'] == '<main hidden>nestedtwo</main>'


def test_unbalanced_css_rolls_back_replacement_and_append(tmp_path):
    state = _transaction(tmp_path, 'style.css', '.base { color: red; }')
    sources.merge_page_edits_transactionally(
        [{'path': 'style.css', 'op': 'append', 'new': '.first { color: green; }'}], **state,
    )
    before = deepcopy(state)
    with pytest.raises(sources.MergeConflictError, match='Invalid CSS'):
        sources.merge_page_edits_transactionally([
            {'path': 'style.css', 'old': 'red', 'new': 'blue'},
            {'path': 'style.css', 'op': 'append', 'new': '.broken {'},
        ], page_index=1, **state)
    assert state == before
    assert (tmp_path / 'style.css').read_text() == '.base { color: red; }'


def test_tail_replace_promoted_and_ordered_with_explicit_append(tmp_path):
    rule = '.base { color: red; }'
    state = _transaction(tmp_path, 'style.css', rule)
    delta = '\n.last { display: grid; }'
    edit = {'path': 'style.css', 'old': rule, 'new': rule + delta}
    _, canonical = sources.resolve_model_edits(json.dumps({'edits': [edit]}), state['staged'])
    assert canonical == [{'path': 'style.css', 'op': 'append', 'new': delta}]
    sources.merge_page_edits_transactionally([edit], page_index=1, **state)
    sources.merge_page_edits_transactionally(
        [{'path': 'style.css', 'op': 'append', 'new': '.first { display: flex; }'}], page_index=0, **state,
    )
    assert state['full_bases']['style.css'] == rule
    assert state['staged']['style.css'].splitlines() == [rule, '.first { display: flex; }', delta.strip()]


def test_parse_caches_are_plan_local_and_do_not_share_mutable_state():
    first_plan = excerpt.ExcerptParseCache()
    second_plan = excerpt.ExcerptParseCache()
    source = 'const one = 1;\nconst two = 2;\n'
    parsed = excerpt.parse_js_statements(source, parse_cache=first_plan)

    assert parsed is not None
    assert first_plan.get('js', source)[0] is True
    assert second_plan.get('js', source)[0] is False
    assert excerpt.parse_js_statements(source, parse_cache=second_plan) == parsed
