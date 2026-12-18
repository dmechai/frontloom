import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest

from frontloom import app, brief_material as material, design_helpers as design, page_analysis as analysis, route_evidence
from frontloom.source_index import Index, MAX_RESOURCE_BYTES
from frontloom.source_requests import DOCUMENT_LIMIT, ModelRun, markdown, messages, size


def scan(root, files):
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    index = Index.scan(root)
    return index, analysis.reconcile(index, [], index.entries())


NAV = '''<nav><a href="#a" aria-controls="one" data-inventory-route="甲" aria-label="错误">短</a>
<a href="#b" aria-controls="two" aria-label="甲">乙</a></nav>'''
BODY = '''<section id="one"><h2>甲容器</h2><button id="save" onclick="submitOne()">提交</button></section>
<section id="two"><h2>乙容器</h2><button id="cancel">取消</button></section>'''


@pytest.mark.parametrize('home,script,count', [('', '', 3), ('', 'location.replace("#a")', 2),
    ('<h1>首页</h1>', 'location.replace("#a")', 3), ('', 'if (login) location.replace("#a")', 3),
    ('', 'const route = location.hash || "#a"', 2)])
def test_default_requires_positive_evidence(tmp_path, home, script, count):
    index, pages = scan(tmp_path, {'index.html': NAV + '<main>' + home + BODY + '</main><script>' + script + '</script>'})
    assert len(pages) == count
    assert [p['title'] for p in pages[:2]] == ['甲', '甲']
    if count == 2:
        assert pages[0]['aliases'] == ['/']
        assert len(analysis.reconcile(index, [dict(route='/', title='首页', sources=['index.html'])], index.entries())) == 2


def test_route_ranges_and_middle_function(tmp_path):
    code = '// unrelated\n' * 8000 + 'function submitOne() { return 42; }\n' + '// tail\n' * 7000
    index, pages = scan(tmp_path, {'index.html': NAV + BODY + '<script src="a.js"></script><link rel="stylesheet" href="style.css">',
        'a.js': code + 'function stop() { document.getElementById("cancel") }',
        'style.css': '#save {color:green} #cancel {color:red}'})
    reasons, gaps = index.selection(pages[0], pages)
    chunks = list(analysis.chunks_for(index, tmp_path, reasons, lambda x: True))
    text = ''.join(c['content'] for c in chunks)
    assert not gaps and 'return 42' in text and 'color:green' in text
    assert 'cancel' not in text and '乙容器' not in text and 'unrelated' not in text
    coverage = analysis.coverage_for(index, reasons, gaps)['files']['a.js']
    assert coverage['required'][0][0] > 90000 and coverage['outside_route'] and coverage['sha256']
    for c in chunks:
        assert (tmp_path / c['path']).read_text()[slice(*c['range'])] == c['content']


def test_chunks_pack_nearby_route_evidence_into_single_request_chunk(tmp_path):
    source = ''.join(f'function f{i}() {{ return {i}; }}\n' for i in range(300))
    (tmp_path / 'app.js').write_text(source)
    index = Index.scan(tmp_path)
    reasons = route_evidence.Selection()
    reasons['app.js'] = 'route evidence'
    reasons.ranges['app.js'] = [[0, 20], [100, 120], [5000, 5020]]

    chunks = list(analysis.chunks_for(index, tmp_path, reasons, lambda _: True))

    assert len(chunks) == 2
    assert chunks[0]['range'] == [0, 120]
    assert chunks[0]['content'] == source[:120]
    assert chunks[1]['range'] == [5000, 5020]


def test_simple_anchor_and_large_vendor(tmp_path):
    html = '<main><a href="#toc">目录</a><section id="toc">正文</section></main>'
    index, pages = scan(tmp_path, {'index.html': html, 'lib.js': '// short\n' + 'x' * MAX_RESOURCE_BYTES})
    assert len(pages) == 1 and 'lib.js' not in index.files
    reasons, gaps = index.selection(pages[0], pages)
    assert list(analysis.chunks_for(index, tmp_path, reasons, lambda x: True))[0]['content'] == html


@pytest.mark.parametrize('files,first,second', [
    ({'index.html': 'Home', 'about.html': 'About'}, 'index.html', 'about.html'),
    ({'templates/a.html': '{% extends "base.html" %}', 'templates/base.html': '<nav>Header</nav>',
      'templates/b.html': 'B', 'server.py': '@app.get("/first")\ndef f():\n return render_template("a.html")'}, 'templates/a.html', 'templates/b.html'),
    ({'app/a/page.tsx': 'A', 'app/b/page.tsx': 'B', 'app/layout.tsx': 'Root'}, 'app/a/page.tsx', 'app/b/page.tsx'),
    ({'src/main.jsx': 'import A from "./A"; import B from "./B"; <Route path="/a" element={<A/>}/><Route path="/b" element={<B/>}/>',
      'src/A.jsx': 'A', 'src/B.jsx': 'B'}, 'src/A.jsx', 'src/B.jsx'),
    ({'src/main.ts': 'import A from "./A.vue"; import B from "./B.vue"; [{path:"/a",component:A},{path:"/b",component:B}]',
      'src/A.vue': 'A', 'src/B.vue': 'B'}, 'src/A.vue', 'src/B.vue')])
def test_project_boundaries(tmp_path, files, first, second):
    index, pages = scan(tmp_path, files)
    page = next(p for p in pages if first in p['sources'])
    reasons, gaps = index.selection(page, pages)
    assert first in reasons and second not in reasons and not gaps
    if first.startswith('templates'):
        assert 'templates/base.html' in reasons and page['path'] == '/first'
    if first.startswith('app/'):
        assert 'app/layout.tsx' in reasons


def test_repo_seven_routes_and_one_call():
    idx = Index.scan(Path(__file__).parents[1])
    pages = analysis.reconcile(idx, [], idx.entries())
    assert len(pages) == 7
    assert {p['title'] for p in pages} == {'工作台首页', '项目接入', '源码盘点', '文档与设计简报', '设计画布', '设计审阅', '实现与验证'}
    brief = '## Shared rules\n' + '必须使用 16px 字号。\n' * 1500
    project = dict(pages=pages, analysis=dict(design_brief=brief, shared_request_id='r'))
    for p in pages:
        context = material.document_context(project, p, [], [], {})
        assert '16px' in context['shared_design_brief'] and size(messages('写简报', context)) < DOCUMENT_LIMIT
    assert material.compact_rules({'design_brief': brief}, pages[0], pages) == brief
    scratch = material.document_context(dict(source_mode='scratch', analysis={}, pages=[]), {'purpose': '用户原文'}, [], [], {})
    assert scratch['page']['purpose'] == '用户原文' and not scratch['source_evidence_excerpts']


def test_concurrent_chapters_and_pages():
    active = peak = 0
    async def send(msg):
        nonlocal active, peak
        assert size(msg) <= DOCUMENT_LIMIT
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(.005)
        active -= 1
        return '正文' * 5000
    async def exercise():
        await asyncio.gather(*(markdown(ModelRun('p', 'doc', send), 'doc', '要求', {'notes': '中文' * 6000}) for _ in range(3)))
    asyncio.run(exercise())
    assert peak == 2


def test_history_and_failed_refresh():
    prior = dict(id='old', selected=True, document='稿件', path='/', title='旧名', design_notes='备注', analysis_status='ready')
    candidate = dict(path='/#a', title='甲', aliases=['/'], stable_key='a')
    assert design.discovered_pages([candidate], [prior])[0]['id'] != 'old'
    assert design.merge_discovered_pages([prior], [prior], failed_keys=['a']) == [prior]
    skipped = [dict(path='/', reason='合并')]
    history = design.preserve_aliases([candidate | {'id': 'new'}], [prior], [{'page_id': 'old'}], skipped)
    assert history[0]['document'] == '稿件' and '保留旧页' in skipped[0]['reason']


def test_visual_prompt_and_final_limit(monkeypatch):
    pages = [dict(id=x, title=x, document='文档' + x, design_notes='备注' + x,
                  features=['事实' + x], navigation=['/route-' + x]) for x in ['a', 'b']]
    project = dict(pages=pages, analysis={'design_brief': '按钮使用蓝色。\n' * 2000})
    monkeypatch.setattr(app, 'project_record', lambda _: project)
    payload = app.GenerateInput(project_id='p', page_id='a', page_ids=['a', 'b'], prompt='画一屏')
    prompt = app.design_request(payload)[0]
    assert len(prompt.encode()) < 15000
    assert prompt.count('文档a') == 1
    assert '文档b' not in prompt and '备注a' not in prompt and '备注b' not in prompt
    assert '事实a' in prompt and '/route-a' in prompt
    assert '事实b' not in prompt and '/route-b' not in prompt
    payload.prompt = '字' * 31999
    with pytest.raises(app.HTTPException, match='32000'):
        app.design_request(payload)


@pytest.mark.parametrize('headers,text,delay', [({'Retry-After':'12'}, 'cooldown 30', 12), ({}, 'cooldown 42 seconds', 42), ({'Retry-After':'1200'}, '', 60)])
def test_retry_wait_and_first_error(headers, text, delay):
    responses = [httpx.Response(502, headers=headers, text=text), httpx.Response(503, text='No available compatible accounts')]
    body = {'prompt':'视觉'}
    log = {}
    with patch.object(app, 'relay_request', side_effect=responses), patch.object(asyncio, 'sleep') as sleep:
        with pytest.raises(app.HTTPException) as exc:
            asyncio.run(app.request_design_image('https://example.com', diagnostics=log, json=body))
        sleep.assert_awaited_once_with(delay)
    assert '502' not in exc.value.detail and '503' not in exc.value.detail and '账号' in exc.value.detail
    assert log['request_bytes'] == len(httpx.Request('POST','https://example.com',json=body).content)
    assert [a['status'] for a in log['attempts']] == [502, 503]
    assert all(a['elapsed_ms'] >= 0 for a in log['attempts'])
