from __future__ import annotations

import pytest

from frontloom.layout_css import analyze_layout_css, _selector_objects
from frontloom.layout_dom import LayoutDOM
from frontloom.implementation_sources import validate_implementation, UnsafePresentation

SELECTOR = '#project .entry-options > .setup-entry-caption'
RULE = SELECTOR + ' { display: none; }'
HTML = '''<section id="project"><div class="entry-options">
<button id="sourceStart">接入源码</button><button id="scratchStart">从零设计</button>
<span class="setup-entry-caption setup-source-caption" data-en="Existing project">从服务器接入已有项目</span>
<span class="setup-entry-caption setup-scratch-caption" data-en="New design">无需源码，创建全新设计</span>
</div></section>'''


def test_report_premise_and_dom_correction():
    assert _selector_objects(SELECTOR) == ['container']
    assert analyze_layout_css(RULE, path='style.css')[0][1] == 'scope'
    risks = analyze_layout_css(RULE, path='style.css', dom=LayoutDOM([HTML]))
    assert risks == [(SELECTOR, 'local_visibility', '局部控件或内容被隐藏，影响无法确认')]


@pytest.mark.parametrize('name', ['setup-entry-caption', 'workspace-help', 'layout-description', 'ordinary'])
def test_actual_leaf_role_does_not_depend_on_class_name(name):
    html = f'<main><p class="{name}">说明</p></main>'
    risks = analyze_layout_css(f'.{name} {{visibility:hidden}}', path='style.css', dom=LayoutDOM([html]))
    assert risks[0][1] == 'local_visibility'


@pytest.mark.parametrize('target', [
    '<div class="setup-entry-caption">说明</div>',
    '<span class="setup-entry-caption"><button>继续</button></span>',
    '<span class="setup-entry-caption" role="region">主要内容</span>',
])
def test_real_containers_remain_blocked(target):
    html = '<section id="project"><div class="entry-options">' + target + '</div></section>'
    assert analyze_layout_css(RULE, path='style.css', dom=LayoutDOM([html]))[0][1] == 'scope'


@pytest.mark.parametrize('html,selector', [
    (HTML + '<div class="setup-entry-caption"></div>', '.setup-entry-caption'),
    (HTML, '#other .setup-entry-caption'),
    (HTML, '#project > .setup-entry-caption'),
    (HTML, '#project :is(.setup-entry-caption)'),
    (HTML, '#project [data-kind="caption"]'),
    ('<main><span class="setup-entry-caption">说明</main>', '.setup-entry-caption'),
    ('<template>' + HTML + '</template>', SELECTOR),
    ('<div :class="dynamic">' + HTML + '</div>', SELECTOR),
])
def test_unknown_and_mixed_scope_stays_blocked(html, selector):
    # 无法补证时保留原有静态拦截，不得凭局部 DOM 豁免。
    assert analyze_layout_css(selector + '{display:none}', path='style.css', dom=LayoutDOM([html]))


@pytest.mark.parametrize('css_first', [True, False])
def test_candidate_html_is_used_independent_of_edit_order(css_first):
    old = '<section id="project"><div class="entry-options"></div></section>'
    changes = {'style.css': {'before': '', 'after': RULE}, 'index.html': {'before': old, 'after': HTML}}
    if not css_first:
        changes = dict(reversed(list(changes.items())))
    with pytest.raises(UnsafePresentation) as caught:
        validate_implementation(changes, source_context={'index.html': old})
    assert caught.value.reason == 'local_visibility'
    assert '全局/通用' not in caught.value.detail


def test_all_entry_documents_and_original_container_are_considered():
    with pytest.raises(UnsafePresentation, match='无法确认'):
        validate_implementation({'style.css': {'before': '', 'after': RULE}}, source_context={
            'index.html': HTML,
            'other.html': HTML.replace('<span ', '<div ').replace('</span>', '</div>'),
        })
    with pytest.raises(UnsafePresentation, match='无法确认'):
        validate_implementation({'style.css': {'before': '', 'after': RULE}, 'index.html': {
            'before': HTML.replace('<span ', '<div ').replace('</span>', '</div>'), 'after': HTML,
        }})


@pytest.mark.parametrize('rule', [
    '#project {display:none}', '#sourceStart {display:none}', '#scratchStart {visibility:hidden}',
    '#project {width:22px}', '#project {grid-template-columns:16% minmax(0,1fr)}',
    '#project {display:contents}', '#project:has(button) {color:red}',
    '#project {grid-template-columns:0 1fr}', 'body {display:none}',
])
def test_existing_safety_boundaries_are_preserved(rule):
    with pytest.raises(UnsafePresentation):
        validate_implementation({'style.css': {'before': '', 'after': rule}}, source_context={'index.html': HTML})


def test_correct_role_is_not_a_page_wide_exemption():
    safe = '#project .setup-entry-caption {color:blue} #project button::before {width:22px;position:absolute}'
    assert validate_implementation({'style.css': {'before': '', 'after': safe}}, source_context={'index.html': HTML})['checked']
    with pytest.raises(UnsafePresentation):
        validate_implementation({'style.css': {'before': '', 'after': safe + ' #project{width:22px}'}},
                                source_context={'index.html': HTML})


def test_deep_descendant_selectors_do_not_backtrack():
    html = '<div class="x">' * 100 + '<span class="leaf">说明</span>' + '</div>' * 100
    dom = LayoutDOM([html])
    assert dom.objects('#missing ' + '.x ' * 30 + '.leaf') is None
    assert dom.objects('.x > .x .leaf') == ['local']
    assert dom.objects('.x > .leaf') == ['local']


def test_size_guards_are_not_relaxed_by_leaf_evidence():
    for rule in ('.setup-entry-caption{width:22px}',
                 '.setup-entry-caption{grid-template-columns:16% minmax(0,1fr)}'):
        assert analyze_layout_css(rule, path='style.css', dom=LayoutDOM([HTML])) == analyze_layout_css(rule, path='style.css')


def test_translation_anchor_guard_is_unchanged():
    with pytest.raises(UnsafePresentation, match='锚点'):
        validate_implementation({'index.html': {'before': HTML, 'after': HTML.replace('data-en="New design"', '')}},
                                source_context={'logic.js': "document.querySelector('[data-en]').dataset.en"})
