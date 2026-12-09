import asyncio
import json

import pytest
from fastapi import HTTPException

from frontloom import page_analysis as analysis
from frontloom.source_index import Index
from frontloom.source_requests import DOCUMENT_LIMIT, ModelRun, SOURCE_LIMIT, STRUCTURE_LIMIT, markdown, size


def test_late_source_complete_and_gap(tmp_path):
    root = tmp_path / 'repo'
    root.mkdir()
    for i in range(155):
        (root / f'{i}.md').write_text('unrelated text')
    (root / 'index.html').write_text('<main><section id="cartPanel"></section><section id="buyPanel"></section></main><script src="./zz.js"></script>')
    (root / 'zz.js').write_text('/*' + '填' * 16000 + '*/\nfunction lateInteraction() {}')
    task = dict(language='English', scope='single', target='cartPanel')
    chunks = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        if 'structure' in body:
            assert size(msg) <= STRUCTURE_LIMIT and 'lateInteraction' not in msg[1]['content']
            return '{"pages":[]}'
        assert size(msg) <= SOURCE_LIMIT
        chunks.extend(body['chunks'])
        return json.dumps({'observations': [dict(ref=c['ref'], purpose='verified') for c in body['chunks']]})

    run = ModelRun('p', 'test', send)
    index = Index.scan(root)
    pages = asyncio.run(analysis.discover(run, index, task))
    assert {p['path'] for p in pages} == {'/#cartPanel', '/#buyPanel'}
    page = analysis.focused(pages, 'cartPanel')[0]
    attempt = analysis.Attempt(tmp_path / 'cache', 'task')
    result = asyncio.run(analysis.analyze_page(run, index, root, page, pages, task, attempt))
    assert set(result['evidence']) == {'index.html', 'zz.js'}
    script = [c for c in chunks if c['path'] == 'zz.js']
    assert len(script) > 1 and 'lateInteraction' in script[-1]['content']
    assert all(b['range'][0] < a['range'][1] for a, b in zip(script, script[1:]))
    coverage = json.loads(attempt.file(page).read_text())['coverage']
    assert coverage['complete'] and not analysis.subtract(coverage['files']['zz.js']['required'], [c['range'] for c in script])
    (root / 'zz.js').unlink()
    with pytest.raises(HTTPException, match='zz.js'):
        asyncio.run(analysis.analyze_page(run, Index.scan(root), root, page, pages, task, attempt))
    assert not json.loads(attempt.file(page).read_text())['coverage']['complete']


@pytest.mark.parametrize('recover', [True, False])
def test_source_json_retry(tmp_path, recover):
    root = tmp_path / 'repo'
    root.mkdir()
    (root / 'index.html').write_text('<main>购物车</main>')
    index = Index.scan(root)
    calls = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        if 'structure' in body:
            return '{"pages":[]}'
        calls.append(msg)
        if recover and len(calls) == 3:
            return json.dumps({'observations': [dict(ref=c['ref'], purpose='购物车') for c in body['chunks']]})
        return '{"observations":['

    run = ModelRun('p', 'test', send)
    task = dict(language='中文', scope='full', target='')
    pages = asyncio.run(analysis.discover(run, index, task))
    attempt = analysis.Attempt(tmp_path / 'cache', 'task')
    operation = analysis.analyze_page(run, index, root, pages[0], pages, task, attempt)
    if recover:
        asyncio.run(operation)
    else:
        with pytest.raises(HTTPException, match='未核实区间：index.html'):
            asyncio.run(operation)
    assert calls == [calls[0]] * 3
    coverage = json.loads(attempt.file(pages[0]).read_text())['coverage']
    assert coverage['complete'] is recover
    record = coverage['files']['index.html']
    assert record['read'] == (record['required'] if recover else [])


def test_nested_static_dependency_and_saved_evidence(tmp_path):
    static = tmp_path / 'frontend' / 'static'
    vendor = static / 'vendor' / 'canvas.js'
    vendor.parent.mkdir(parents=True)
    vendor.write_text('function canvas() {}')
    (static / 'index.html').write_text('<script src="/static/vendor/canvas.js?v=4"></script>')
    index = Index.scan(tmp_path)
    assert index.files['frontend/static/index.html']['deps'] == ['frontend/static/vendor/canvas.js']
    evidence = ['`frontend/static/index.html`：入口；`data/projects.json` 是保存记录。',
                'frontend/static/vendor/canvas.js 第 3 节：画布。', '流程诊断：`#design` 是面板。',
                '`missing.js`：尚未恢复']
    page = analysis.resolve_saved(index, {'path': '/', 'evidence': evidence})
    assert set(page['sources']) == {'frontend/static/index.html', 'frontend/static/vendor/canvas.js', 'missing.js'}
    assert any(g['path'] == 'missing.js' for g in index.selection(page, [page])[1])


def test_document_part_number_includes_merge():
    events = []

    async def send(msg):
        assert size(msg) <= DOCUMENT_LIMIT
        events.append('send')
        return '# verified'

    run = ModelRun('p', 'doc', send, events.append)
    asyncio.run(markdown(run, 'document', 'write', {'existing': '章节\n' * 12000}))
    assert run.count >= 3
    assert events == [event for part in range(1, run.count + 1) for event in (part, 'send')]
