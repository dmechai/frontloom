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
