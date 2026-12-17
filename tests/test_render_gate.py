from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from frontloom import app, render_gate, implementation_sources


def test_geometry_gate_is_fail_closed_when_service_is_missing(monkeypatch):
    monkeypatch.delenv("RENDER_CHECK_URL", raising=False)
    with pytest.raises(HTTPException) as failed:
        render_gate.check_files({"index.html": "<main>Ready</main>"}, ["index.html"])
    assert failed.value.status_code == 503
    assert "未放行" in failed.value.detail


def test_geometry_gate_rejects_a_blocked_render_and_candidate_hash_mismatch(monkeypatch):
    class Reply:
        status_code = 200
        def json(self):
            return {"candidate_sha256": render_gate._canonical_digest({"index.html": "<main>Ready</main>"}),
                    "status": "blocked", "issues": [{"kind": "narrow_primary"}]}

    monkeypatch.setenv("RENDER_CHECK_URL", "http://render-check:8090")
    monkeypatch.setattr(render_gate.httpx, "post", lambda *args, **kwargs: Reply())
    with pytest.raises(HTTPException) as failed:
        render_gate.check_files({"index.html": "<main>Ready</main>"}, ["index.html"])
    assert failed.value.status_code == 422


def test_candidate_uses_staged_files_and_rejects_unsafe_paths(tmp_path):
    (tmp_path / "index.html").write_text("<main>before</main>")
    (tmp_path / "style.css").write_text("main { color: black; }")
    files, entries = render_gate.encode_project(
        tmp_path, ["index.html", "style.css"],
        {"style.css": {"before": "main { color: black; }", "after": "main { color: blue; }"}},
    )
    assert files["style.css"] == "main { color: blue; }"
    assert entries == ["index.html"]
    with pytest.raises(HTTPException):
        render_gate.encode_project(tmp_path, ["../outside.html"], {})


def test_framework_projects_are_not_reported_as_render_verified(tmp_path):
    (tmp_path / "index.html").write_text("<main>Ready</main>")
    with pytest.raises(HTTPException, match="框架项目"):
        render_gate.encode_project(tmp_path, ["index.html"],
                                   {"src/App.vue": {"before": "<template />", "after": "<template><main /></template>"}})


def test_css_guard_rejects_new_global_layout_rules_but_allows_page_scope():
    with pytest.raises(HTTPException, match="全局/通用容器"):
        implementation_sources.validate_implementation({
            "style.css": {"before": ".card { color: black; }",
                          "after": ".card { color: black; display: grid; }"}
        })
    result = implementation_sources.validate_implementation({
        "style.css": {"before": ".inventory-page .card { color: black; }",
                      "after": ".inventory-page .card { color: black; display: grid; }"}
    })
    assert result["checked"] == ["style.css"]


def test_scoped_title_hide_only_narrows_existing_condition():
    old = '#workspace #project .setup-columns .setup-result:has(#projectNext:enabled) #projectChecksTitle { display:none; }'
    scoped = 'body[data-workspace-home] ' + old

    def check(after):
        return implementation_sources.validate_implementation({'workspace-layout.css': {'before': old, 'after': after}})

    # 增加祖先改变优先级，不能再把它当作原规则。
    assert check(old)['checked'] == ['workspace-layout.css']
    for unsafe in (scoped, scoped.replace('#projectNext', '#other'), scoped.replace('#projectChecksTitle', '#project'),
                   scoped.replace('display:none;', 'display:none;position:fixed;'),
                   scoped.replace(' #workspace', ', body #workspace'), scoped + ' body {display:none}',
                   'body[data-workspace-home] #workspace { display:none; }',
                   old + scoped, scoped + ' .panel {display:contents}'):
        with pytest.raises(implementation_sources.UnsafePresentation):
            check(unsafe)
    with pytest.raises(implementation_sources.UnsafePresentation):
        check(scoped.replace('#projectNext', '#different'))
    with pytest.raises(implementation_sources.UnsafePresentation, match='全局/通用'):
        implementation_sources.validate_implementation({
            'page.css': {'before': old, 'after': old},
            'other.css': {'before': '', 'after': 'body {display:none}'},
        })


def test_scoped_visibility_exception_requires_same_unconditional_value_and_priority():
    target = '#workspace #project .setup-columns .setup-result:has(#projectNext:enabled) #projectChecksTitle'
    scoped = 'body[data-workspace-home] ' + target
    assert implementation_sources.validate_implementation({
        'workspace-layout.css': {'before': target + '{display:none}', 'after': target + '{display:none;color:red}'}
    })['checked'] == ['workspace-layout.css']

    for before, after in (
        ('.x{display:none}.y{display:block}', '.y{display:block}.x{display:none}'),
        ('.x{display:none;display:block}', '.x{display:none}'),
        ('', '.x{display:none ! important}'),
        (target + '{display:block}', scoped + '{display:none}'),
        (target + '{display:none!important}', scoped + '{display:none}'),
        (target + '{display:none}', scoped + '{display:none!important}'),
        (target + '{display:none}' + target + '{display:block}', scoped + '{display:none}'),
    ):
        with pytest.raises(implementation_sources.UnsafePresentation):
            implementation_sources.validate_implementation({'workspace-layout.css': {'before': before, 'after': after}})


def test_only_real_setup_caption_switch_can_defer_visibility_to_render():
    html = '''<section id="project"><div class="entry-options">
    <button id="sourceStart">接入源码</button><button id="scratchStart">从零设计</button>
    <span class="setup-entry-caption setup-source-caption">现有项目说明</span>
    <span class="setup-entry-caption setup-scratch-caption">新建项目说明</span></div></section>'''
    handlers = "$('sourceStart').onclick = () => $('projectPath').focus(); $('scratchStart').onclick = () => $('scratchTitle').focus();"
    css = 'body[data-workspace-home] #project .entry-options > .setup-source-caption { display:none; }'
    result = implementation_sources.validate_implementation(
        {'style.css': {'before': '', 'after': css}},
        source_context={'index.html': html, 'workspace.js': handlers}, defer_visibility=True,
    )
    assert result['visibility'][0]['selector'] == css.split(' {')[0]
    with pytest.raises(implementation_sources.UnsafePresentation):
        implementation_sources.validate_implementation({'style.css': {'before': '', 'after': css + '#sourceStart{display:none}'}},
            source_context={'index.html': html, 'workspace.js': handlers}, defer_visibility=True)

    with pytest.raises(implementation_sources.UnsafePresentation):
        implementation_sources.validate_implementation(
            {'style.css': {'before': '', 'after': css}}, source_context={'index.html': html})
    with pytest.raises(implementation_sources.UnsafePresentation, match='全局/通用'):
        implementation_sources.validate_implementation(
            {'style.css': {'before': '', 'after': css + ' body{display:none}'},
             'index.html': {'before': html, 'after': html}},
            source_context={'workspace.js': handlers})


def test_16_percent_hidden_sidebar_regression_is_static_blocked():
    before = "#pagesPanel { display: block; } .briefs-sidebar { display: block; }"
    incident = "#pagesPanel { display: grid; grid-template-columns: 16% minmax(0, 1fr); } .briefs-sidebar { display: none; }"
    with pytest.raises(HTTPException, match="窄|响应式|全局/通用容器"):
        implementation_sources.validate_implementation({"workspace-layout.css": {"before": before, "after": incident}})


def test_public_uploaded_source_is_only_inspected_as_text(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("uploaded code must never reach the browser renderer")
    monkeypatch.setattr(render_gate, "check_files", forbidden)
    payload = b"<title>sample</title><script>document.title='executed'; fetch('http://127.0.0.1:8080/private')</script>"
    with TestClient(app.app) as client:
        response = client.post("/api/projects/inspect-upload", content=payload,
                               headers={"x-frontloom-filename": "sample.html"})
    assert response.status_code == 200
    assert response.json()["processed"] is True
    assert response.json()["title"] == "sample"
