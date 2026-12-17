"""Production generation, merge, isolated renderer and write gate; never contact a model."""
import io
import json
import os
from pathlib import Path
import subprocess
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from frontloom import app, visual_gate, render_gate

ROOT = Path(__file__).resolve().parents[1]
CSS = '@media(max-width:700px){#project .entry-options > .hint{display:none}}'
HTML = '''<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css">
<main id="project"><h1>项目接入</h1><div class="entry-options">
<button id="sourceStart" aria-pressed="true">接入源码</button>
<button id="scratchStart" aria-expanded="false">从零设计</button>
<span class="hint">项目操作说明</span><span>接入现有源码或从零设计</span></div>
<input id="projectPath"><form id="scratchDesignForm" hidden><input id="scratchTitle"></form></main>'''


def sandbox(payload):
    command = ['docker','run','--rm','-i','--network','none','--cap-drop=ALL',
               '--security-opt',f'seccomp={ROOT}/security/render-check/seccomp.json',
               '-v',f'{ROOT}/frontloom/render_service/app.py:/srv/render-check/app.py:ro',
               '-v',f'{ROOT}/frontloom/render_service/navigation.py:/srv/render-check/navigation.py:ro',
               os.environ['TEST_RENDER_IMAGE'],'python','-c',
               'import sys,json,asyncio,app; print(json.dumps(asyncio.run(app.check(app.CheckRequest(**json.load(sys.stdin))))))']
    return json.loads(subprocess.run(command, input=json.dumps(payload), text=True,
                                     capture_output=True, check=True, timeout=100).stdout)


def test_partial_review_only_reuses_independent_verified_page(tmp_path, monkeypatch):
    site = tmp_path/'site'
    site.mkdir()
    names = ['a.html','b.html']
    for name in names:
        (site/name).write_text('<main>Before</main>')
    monkeypatch.setattr(app.settings, 'allowed_project_roots', str(site))
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path/'data')
    monkeypatch.setattr(app, 'channel', lambda *_: ('https://invalid.invalid','','mock','openai'))
    monkeypatch.setattr(app, 'PLAN_GENERATION_CONCURRENCY', 2)
    image = io.BytesIO()
    Image.new('RGB',(8,8)).save(image,format='PNG')
    ids, calls = [], []

    async def reply(*args, **kwargs):
        page = app.implementation_page_context.get()
        name = names[ids.index(page)]
        calls.append(name)
        return json.dumps(dict(coverage=dict(page_id=page,component='main',files=[name],
                                             summary='Update heading',consistency='Shared controls retained'),
                               edits=[dict(path=name,old='Before',new='After')]))

    def capture(files, entries, **kwargs):
        return dict(checked=[dict(entry=e,viewport=dict(width=w),png=visual_gate.png(Image.new('RGB',(8,8))),
            regions=1,controls=0,primary={},bodyTextLength=5,pageWidth=w,pageErrors=[])
            for e in entries for w,_ in render_gate.RENDERED_VIEWPORTS],issues=[])

    monkeypatch.setattr(app,'chat_with_channel',reply)
    monkeypatch.setattr(render_gate,'check_files',capture)
    monkeypatch.setattr(visual_gate,'compare',AsyncMock(side_effect=[[],[visual_gate.issue('vision')],[],[]]))
    with TestClient(app.app) as client:
        pid = client.post('/api/projects',json={'path':str(site)}).json()['id']
        app.store(pid,{'analysis':{'design_brief':'Consistent spacing'}})
        for name in names:
            page = client.post('/api/pages',json=dict(project_id=pid,title=name,path='/'+name)).json()['id']
            ids.append(page)
            client.patch(f'/api/pages/{pid}/{page}',json={'document':'# Heading'})
            aid = client.post(f'/api/designs/import/{pid}/{page}',content=image.getvalue()).json()['id']
            assert client.post(f'/api/artifacts/{pid}/{aid}/approve').status_code == 200
        url = f'/api/implementation/{pid}'
        failure = client.post(url+'/plan')
        assert failure.status_code == 422, failure.text[:200]
        state = client.get(url+'/jobs').json()
        assert state['completed'] == 1 and [p['state'] for p in state['pages']] == ['saved','failed'], state
        result = client.post(url+'/plan',json={'previous_batch':state['batch_id']})
        assert result.status_code == 200, result.text[:200]
        assert calls.count('a.html') == 1 and calls.count('b.html') == 2
        assert result.json()['diff'].count('+<main>After</main>') == 2


RAIL = '#project.setup-workspace > .setup-route-rail'
NAV_CSS = '@media(max-width:700px){' + RAIL + '{display:none} #project .toggle{display:block}}'
LINKS = '<a href="#first">第一项</a> <a href="#second">第二项</a>'
NAV_HTML = f'''<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css">
<main id="project" class="setup-workspace"><h1>项目接入</h1>
<nav class="setup-route-rail">{LINKS}</nav>
<button class="toggle" aria-controls="menu" aria-expanded="false">菜单</button>
<nav id="menu" hidden>{LINKS}</nav>
<section id="first">第一项目标</section><section id="second">第二项目标</section></main>
<script>document.querySelector('.toggle').onclick = function() {{
  const nav = document.querySelector('#menu'); nav.hidden = !nav.hidden;
  this.setAttribute('aria-expanded', String(!nav.hidden));
}}</script>'''


@pytest.mark.parametrize('fault', ['none','handler','other','blocked','missing', 'nav-ok', 'nav-keyboard', 'nav-lost',
                                   'nav-target', 'nav-covered', 'nav-other', 'nav-boundary', 'nav-unknown'])
def test_generated_switch(tmp_path, monkeypatch, fault):
    site = tmp_path/'site'
    site.mkdir()
    js = (ROOT/'frontloom/static/workspace.js').read_text()
    handlers = js[js.index("$('sourceStart').onclick"):js.index("window.addEventListener('hashchange'")]
    if fault == 'handler':
        handlers = '/*' + handlers + '*/'
    html = HTML + '<script>const $=id=>document.getElementById(id);' + handlers + '</script>'
    navigation = fault.startswith('nav-')
    css = NAV_CSS if navigation else CSS
    old = '#project{color:black}'
    other = html if fault == 'other' else '<main>另一页的关键内容</main>'
    if navigation:
        old += '#project .toggle{display:none}'
        html = NAV_HTML
        if fault == 'nav-lost':
            css = '@media(max-width:700px){' + RAIL + '{display:none}}'
        if fault == 'nav-keyboard':
            html = html.replace('<button ', '<button tabindex="-1" ')
        if fault == 'nav-target':
            html = html.replace('hidden>'+LINKS, 'hidden>'+LINKS.replace('#second','#first'))
        if fault == 'nav-covered':
            html = html.replace('<button ', '<div style="position:relative"><button ').replace(
                '</button>', '</button><div style="position:absolute;inset:0"></div></div>')
        if fault == 'nav-other':
            other = '<link rel="stylesheet" href="style.css"><main class="other">另一页的关键内容</main>'
            css += '@media(max-width:700px){.other{color:red}}'
        if fault == 'nav-boundary':
            old += '@media(width:699px){#project .toggle{pointer-events:none}}'
    (site/'index.html').write_text(html)
    (site/'other.html').write_text(other)
    (site/'style.css').write_text(old)
    monkeypatch.setattr(app.settings,'allowed_project_roots',str(site))
    monkeypatch.setattr(app.settings,'writable_project_roots',str(site))
    monkeypatch.setattr(app.settings,'data_dir',tmp_path/'data')
    monkeypatch.setattr(app,'channel',lambda *_: ('https://invalid.invalid','','mock','openai'))
    monkeypatch.setattr(visual_gate,'compare',AsyncMock(return_value=[]))
    monkeypatch.setenv('RENDER_CHECK_URL','http://isolated.invalid')
    runs = []

    def render(url, **kwargs):
        payload = kwargs['json']
        runs.append(payload)
        assert set(payload['entries']) == {'index.html','other.html'}
        assert set(payload['widths']) == {375,699,700,701}
        if fault == 'missing':
            return httpx.Response(200,json={'candidate_sha256':payload['candidate_sha256'],'checked':[]})
        result = sandbox(payload)
        if fault == 'nav-unknown':
            result['checked'][0]['states'][0].pop('navigation')
        return httpx.Response(200,json=result)

    monkeypatch.setattr(render_gate.httpx,'post',render)
    if fault != 'missing' and not os.getenv('TEST_RENDER_IMAGE'):
        pytest.skip('set TEST_RENDER_IMAGE for isolated Chromium')
    with TestClient(app.app) as client:
        pid = client.post('/api/projects',json={'path':str(site),'writable':True}).json()['id']
        app.store(pid,{'analysis':{'design_brief':'Consistent spacing'}})
        page = client.post('/api/pages',json=dict(project_id=pid,title='Home',path='/')).json()['id']
        client.patch(f'/api/pages/{pid}/{page}',json={'document':'# Project setup'})
        image = io.BytesIO()
        Image.new('RGB',(8,8)).save(image,format='PNG')
        aid = client.post(f'/api/designs/import/{pid}/{page}',content=image.getvalue()).json()['id']
        assert client.post(f'/api/artifacts/{pid}/{aid}/approve').status_code == 200
        extra = '@media(max-width:700px){#scratchStart{pointer-events:none}}' if fault == 'blocked' else ''
        reply = dict(coverage=dict(page_id=page, component='#project',files=['style.css'],
                                   summary='Responsive project captions',consistency='Keep shared controls'),
                     edits=[dict(path='style.css',old=old,new=old+css+extra)])
        monkeypatch.setattr(app,'chat_with_channel',AsyncMock(return_value=json.dumps(reply)))
        url = f'/api/implementation/{pid}'
        response = client.post(url+'/plan',json={'auto_repair':False})
        assert runs, response.text[:300]
        if navigation:
            assert len(runs) == 2 and all(run['navigation'] for run in runs)
        assert app.chat_with_channel.await_count == 1
        assert (site/'style.css').read_text() == old
        if fault in ('other', 'blocked'):
            assert len(runs) == 2
        if fault not in ('none', 'nav-ok'):
            assert response.status_code == 422, response.text[:300]
            assert not list((tmp_path/'data').rglob('implementation.json'))
            assert client.post(url+'/apply',json={'token':'not-approved'}).status_code == 409
            assert (site/'style.css').read_text() == old
            state = client.get(url+'/jobs').json()
            assert state['completed'] == 0
            assert not json.loads(next((tmp_path/'data').rglob('*generation*.json')).read_text())['entries']
        else:
            assert response.status_code == 200, response.text[:300]
            result = response.json()
            assert runs[-1]['files']['style.css'].endswith(css)
            assert result['render_check']['visibility']
            assert result['render_check']['status'] == 'passed'
            if navigation:
                assert result['render_check']['correction_requests_used'] == 0
                saved = client.get(url+'/jobs').json()
                assert saved['status'] == 'ready' and saved['proposal']['token'] == result['token']
                path = next((tmp_path/'data').rglob('implementation.json'))
                original = path.read_bytes()
                plan = json.loads(original)
                plan['render_check']['version'] = 'stale'
                path.write_text(json.dumps(plan))
                assert client.post(url+'/apply',json={'token':result['token']}).status_code == 422
                assert (site/'style.css').read_text() == old
                path.write_bytes(original)
                assert (site/'other.html').read_text() == other
            assert client.post(url+'/apply',json={'token':result['token']}).status_code == 200
            assert (site/'style.css').read_text() == runs[-1]['files']['style.css']
            assert (site/'other.html').read_text() == other


def test_navigation_requires_one_semantic_page_and_explicit_deferral():
    from frontloom.implementation_sources import validate_implementation, UnsafePresentation
    rule = '@media(min-width:1100px){' + RAIL + '{visibility:hidden}}'
    files = {'style.css': dict(before='', after=rule)}
    source = {'index.html': NAV_HTML}
    result = validate_implementation(files, source_context=source, defer_visibility=True)
    assert result['visibility'][0]['kind'] == 'navigation'
    assert visual_gate.probe_options(result['visibility'])['widths'] == [375, 1099, 1100, 1101]
    with pytest.raises(UnsafePresentation):
        validate_implementation(files, source_context=source)
    for documents in ({}, {**source, 'other.html': NAV_HTML},
                      {'index.html': NAV_HTML.replace('<nav', '<div').replace('</nav>', '</div>')}):
        with pytest.raises(UnsafePresentation):
            validate_implementation(files, source_context=documents, defer_visibility=True)
    for css in (rule + 'main{display:none}', rule + '#project{width:10px}', rule.replace(RAIL, '.setup-route-rail')):
        with pytest.raises(UnsafePresentation):
            validate_implementation({'style.css': dict(before='', after=css)}, source_context=source, defer_visibility=True)


@pytest.mark.parametrize('condition', ['', '@media(print)', '@media(max-width:100vw)', '@media(max-width:1600px)'])
def test_unbounded_navigation_stays_blocked(condition):
    from frontloom.implementation_sources import validate_implementation, UnsafePresentation
    rule = RAIL + '{display:none}'
    css = condition + '{' + rule + '}' if condition else rule
    with pytest.raises(UnsafePresentation) as caught:
        validate_implementation({'style.css': dict(before='', after=css)},
                                source_context={'index.html': NAV_HTML}, defer_visibility=True)
    assert caught.value.reason == 'scope'


@pytest.mark.skipif(not os.getenv('TEST_RENDER_IMAGE'), reason='requires isolated Chromium')
def test_original_unconditional_hide_loses_navigation_at_all_widths():
    # Reproduce the known declaration separately from the static refusal. No
    # assumption about the missing portion of the historical model response.
    files = {'index.html': NAV_HTML, 'style.css': '#project .toggle{display:none}'}
    for hidden in (False, True):
        if hidden:
            files['style.css'] += RAIL + '{display:none}'
        result = sandbox(dict(files=files, entries=['index.html'], widths=[375],
                              candidate_sha256=render_gate._canonical_digest(files)))
        assert {row['viewport']['width'] for row in result['checked']} >= {375, 1440}
        assert all(not row['pageErrors'] and row['controls'] == (0 if hidden else 2) for row in result['checked'])
