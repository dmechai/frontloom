import asyncio
import json
from pathlib import Path

import pytest
from fastapi import HTTPException

from frontloom import page_analysis as analysis, run_logs
from frontloom.source_index import Index, source_paths
from frontloom.source_requests import BODY_LIMIT, DOCUMENT_LIMIT, ModelRun, SOURCE_LIMIT, STRUCTURE_LIMIT, SharedBriefMergeBlocked, markdown, size


def test_focused_single_target_without_match_does_not_fall_back_to_all_candidates():
    pages = [{"title": "首页", "path": "/", "route": "/", "panelId": "", "stable_key": "home"}]
    assert analysis.focused(pages, "/missing") == []


def test_single_scope_discovery_prompt_carries_target_and_redesign_goal(tmp_path):
    (tmp_path / 'index.html').write_text('<main><h1>商品详情</h1><a href="/cart">购买</a></main>')
    calls = []

    async def send(messages):
        calls.append(messages)
        return '{"pages": []}'

    asyncio.run(analysis.discover(ModelRun('p', 'single', send), Index.scan(tmp_path), {
        'language': '中文', 'scope': 'single', 'target': '/products/:id',
        'instructions': '突出库存与购买入口',
    }))
    user_context = json.loads(calls[0][1]['content'])
    assert user_context['task']['target'] == '/products/:id'
    assert '突出库存与购买入口' in calls[0][0]['content']


def test_single_target_multiple_matches_returns_candidates_without_conflict():
    pages = [
        {"title": "订单列表", "path": "/#orders", "route": "/", "panelId": "orders", "stable_key": "orders"},
        {"title": "订单详情", "path": "/#order-detail", "route": "/", "panelId": "order-detail", "stable_key": "detail"},
    ]
    assert analysis.focused(pages, "订单") == pages


def test_discovery_publishes_local_candidates_before_model_calls(tmp_path):
    (tmp_path / 'index.html').write_text('<html><head><title>Home</title></head><body><main>Welcome</main></body></html>')
    index = Index.scan(tmp_path)
    calls = 0
    published_before_model = []

    async def send(msg):
        nonlocal calls
        calls += 1
        return '{"pages": []}'

    run = ModelRun('p', 'inventory_full', send)
    asyncio.run(analysis.discover(
        run, index, {'language': '中文', 'scope': 'full', 'target': ''},
        on_batch=lambda candidates: published_before_model.append((calls, list(candidates)))))

    assert published_before_model
    first_call_count, first_candidates = published_before_model[0]
    assert first_call_count == 0
    assert any(page['path'] == '/' and page['title'] == 'Home' for page in first_candidates)


def test_discovery_falls_back_to_local_entries_when_model_returns_empty_or_stream_breaks(tmp_path):
    (tmp_path / 'index.html').write_text('<html><head><title>Home</title></head><body><main><h1>Welcome</h1></main></body></html>')
    (tmp_path / 'contact.html').write_text('<title>Contact</title><main>Contact</main>')
    (tmp_path / 'about.html').write_text('<html><head><title>About</title></head><body><main>About</main></body></html>')
    index = Index.scan(tmp_path)
    calls = 0
    events = []

    async def send(msg):
        nonlocal calls
        calls += 1
        if calls == 1:
            return '{"pages": []}'
        raise HTTPException(502, '模型生成中断，已重试 1 次。读取上游数据流时连接中断。')

    run = ModelRun('p', 'inventory_full', send)
    run.log = lambda **fields: events.append(fields)
    checkpoints = []
    pages, repaired = asyncio.run(analysis.discover(
        run, index, {'language': '中文', 'scope': 'full', 'target': ''},
        on_batch=lambda candidates: checkpoints.append(list(candidates))))

    assert repaired == 0
    assert any(page['title'] == 'Home' and page['path'] == '/' for page in pages)
    assert checkpoints and any(event.get('fallback') == 'local_index_entries' for event in events)
    assert any(event.get('batch_completed') and event.get('batch_candidate_count') == 0 for event in events)


@pytest.mark.parametrize('probe', [False, True])
def test_source_paths_exclude_bundles_dependency_directories_and_lock_files(tmp_path, probe):
    files = {
        'static/index.html': b'<main>Home</main>\n',
        'public/index.html': b'<main>Public</main>\n',
        'static/app.js': b'function boot() {}\n',
        'frontloom/static/app.js': b'// short first line\n',
        'frontloom/static/style.css': b'/* short first line */\n',
        'static/vendor/dependency.js': b'export {};\n',
        'static/assets/dependency.css': b'body {}\n',
        'static/minified.js': b'x' * 1001,
        'static/minified.css': '字'.encode() * 334 + b'\n',
        'static/boundary.js': b'x' * 1000 + b'\r\n' + b'y' * 2000,
        'package-lock.json': b'{}\n',
        'nested/yarn.lock': b'',
        'nested/pnpm-lock.yaml': b'',
        'nested/composer.lock': b'',
        'nested/Gemfile.lock': b'',
        'package.json': b'{}\n',
    }
    for name, content in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    expected = {'frontloom/static/app.js', 'frontloom/static/style.css', 'public/index.html', 'static/index.html', 'static/app.js', 'static/boundary.js'}
    assert set(source_paths(tmp_path, probe=probe)) == (expected if probe else expected | {'package.json'})


def test_late_source_complete_and_gap(tmp_path):
    root = tmp_path / 'repo'
    root.mkdir()
    for i in range(155):
        (root / f'{i}.md').write_text('unrelated text')
    (root / 'index.html').write_text('<main><section id="cartPanel"></section><section id="buyPanel"></section></main><script src="./zz.js"></script>')
    (root / 'zz.js').write_text('/*\n' + '填' * 16000 + '*/\nfunction lateInteraction() {}')
    task = dict(language='English', scope='single', target='cartPanel')
    chunks = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        if 'structure' in body:
            assert size(msg) <= STRUCTURE_LIMIT and 'lateInteraction' not in msg[1]['content']
            return '{"pages":[]}'
        assert size(msg) <= SOURCE_LIMIT
        assert len(msg[1]['content'].encode()) <= BODY_LIMIT
        chunks.extend(body['chunks'])
        return json.dumps({'observations': [dict(ref=c['ref'], purpose='verified') for c in body['chunks']]})

    run = ModelRun('p', 'test', send)
    index = Index.scan(root)
    pages, repaired = asyncio.run(analysis.discover(run, index, task))
    assert repaired == 0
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


def test_analyze_page_saves_successful_chunks_when_sibling_chunk_fails(tmp_path, monkeypatch, caplog):
    root = tmp_path / 'repo'
    root.mkdir()
    (root / 'index.html').write_text('0123456789')
    index = Index.scan(root)
    page = {'stable_key': 'candidate', 'path': '/', 'route': '/', 'panelId': '',
            'title': 'Home', 'sources': ['index.html']}
    chunks = [
        {'ref': '0:0:5', 'path': 'index.html', 'range': [0, 5], 'lines': [1, 1], 'content': '01234'},
        {'ref': '0:5:10', 'path': 'index.html', 'range': [5, 10], 'lines': [1, 1], 'content': '56789'},
    ]
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))

    class PartialCache:
        async def analyze(self, run, requested, task, limiter, **kwargs):
            chunk = requested[0]
            if chunk['ref'] == '0:0:5':
                error = HTTPException(504, 'source timed out')
                error.failed_dependency = {'path': chunk['path'], 'ref': '0:2:5', 'range': [2, 5]}
                error.partial_chunks = [{
                    'path': chunk['path'], 'ref': '0:0:2', 'range': [0, 2], 'lines': [1, 1],
                    'facts': {'purpose': 'verified first part', 'features': ['partial']},
                }]
                error.failed_dependencies = [error.failed_dependency]
                raise error
            return {chunk['ref']: {'purpose': 'verified second half', 'features': ['kept']}}

    attempt = analysis.Attempt(tmp_path / 'cache', 'task')
    run = ModelRun('p', 'test', lambda _: None, log_directory=tmp_path / 'logs')
    with run_logs.span(tmp_path / 'logs', '盘点', 'p', 'workspace', 'inventory') as parent:
        with caplog.at_level('INFO'):
            result = asyncio.run(analysis.analyze_page(run, index, root, page, [page], {'language': '中文'}, attempt,
                                                        PartialCache(), asyncio.Semaphore(8)))

    assert result['analysis_status'] == 'incomplete'
    assert result['confidence'] == 'incomplete'
    assert result['features'] == ['partial', 'kept']
    assert result['source_coverage']['complete'] is False
    assert result['source_coverage']['files']['index.html']['read'] == [[0, 2], [5, 10]]
    assert result['source_coverage']['files']['index.html']['missing'] == [[2, 5]]
    events = [json.loads(line) for path in (tmp_path / 'logs').glob('run-*.jsonl')
              for line in path.read_text().splitlines()]
    candidate_events = [event for event in events if event.get('event') in {'candidate_started', 'candidate_incomplete'}]
    assert [event['event'] for event in candidate_events] == ['candidate_started', 'candidate_incomplete']
    assert candidate_events[1]['missing_ranges'] == [{'path': 'index.html', 'range': [2, 5]}]
    assert all(event['run_id'] == parent['run_id'] for event in candidate_events)

    saved = json.loads(attempt.file(page).read_text())
    coverage = saved['coverage']
    assert saved['page']['analysis_status'] == 'incomplete'
    assert attempt.get(page, saved['version']) is None
    assert coverage['complete'] is False
    assert coverage['files']['index.html']['read'] == [[0, 2], [5, 10]]
    assert coverage['files']['index.html']['missing'] == [[2, 5]]
    assert coverage['observations'][0]['range'] == [0, 2]
    assert coverage['observations'][0]['facts']['features'] == ['partial']
    assert coverage['failed_dependencies'] == [{
        'path': 'index.html', 'ref': '0:2:5', 'range': [2, 5], 'status': 504, 'detail': 'source timed out'
    }]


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
    pages, _ = asyncio.run(analysis.discover(run, index, task))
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


def test_summary_retries_only_the_invalid_batch_or_merge():
    pages = [{'path': path, 'purpose': 'x' * 10000} for path in ('/a', '/b')]
    replies = iter(['{"summary":"甲页"}', '[]', '{"summary":"乙页"}',
                    '{"summary":', '{"image_plan":[]}', '{"summary":"两页汇总"}'])
    batches_sent = []

    async def send(msg):
        assert size(msg) <= STRUCTURE_LIMIT
        batches_sent.append(json.loads(msg[1]['content'])['modules'])
        return next(replies)

    result = asyncio.run(analysis.summarize(ModelRun('p', 'test', send), pages, {}, ''))
    assert result['summary'] == '两页汇总'
    assert len(batches_sent) == 6
    assert [row['path'] for row in batches_sent[0]] == ['/a']
    assert [row['path'] for row in batches_sent[1]] == ['/b']
    assert batches_sent[1] == batches_sent[2]
    assert batches_sent[3:] == [[{'summary': '甲页'}, {'summary': '乙页'}]] * 3


def test_summary_compacts_large_pages_without_dropping_any_route_or_saved_facts():
    pages = [{
        'title': f'页面 {i}', 'path': f'/{i}', 'purpose': '页面说明' * 600,
        **{key: [f'{j}：' + '页面事实' * 30 for j in range(100)] for key in analysis.FACTS},
    } for i in range(20)]
    batches_sent = []

    async def send(msg):
        assert size(msg) <= STRUCTURE_LIMIT
        rows = json.loads(msg[1]['content'])['modules']
        if 'path' in rows[0]:
            batches_sent.append(rows)
        return '{"summary":"已汇总"}'

    result = asyncio.run(analysis.summarize(ModelRun('p', 'test', send), pages, {}, ''))
    assert result['summary'] == '已汇总'
    assert len(batches_sent) < len(pages)
    cards = [card for batch in batches_sent for card in batch]
    assert [row['path'] for row in cards] == [page['path'] for page in pages]
    assert all(len(row['features']) == 3 for row in cards)
    assert all(len(page['features']) == 100 for page in pages)


def test_summary_deadline_keeps_completed_batches():
    pages = [{'path': path, 'purpose': 'x' * 10000} for path in ('/fast', '/slow')]

    async def send(msg):
        row, = json.loads(msg[1]['content'])['modules']
        if row['path'] == '/slow':
            await asyncio.Future()
        return '{"summary":"已完成批次"}'

    async def exercise():
        deadline = asyncio.get_running_loop().time() + 0.05
        return await asyncio.wait_for(analysis.summarize(ModelRun('p', 'test', send), pages, {}, '', deadline=deadline), 1)

    result = asyncio.run(exercise())
    assert result['summary'] == '已完成批次'
    assert result['_summary_gap']['error_type'] == 'TimeoutError'
    assert result['_summary_gap']['failed_batches'] == [{'batch': 2, 'paths': ['/slow']}]
    assert result['_summary_batches'] == [{'batch': 1, 'paths': ['/fast'], 'summary': '已完成批次'}]


def test_merge_timeout_with_missing_batch_still_reports_gaps():
    pages = [{'path': f'/{i}', 'purpose': 'x' * 10000} for i in range(3)]

    async def send(msg):
        rows = json.loads(msg[1]['content'])['modules']
        if 'summary' in rows[0]:
            raise TimeoutError
        if rows[0]['path'] == '/1':
            raise HTTPException(502, 'missing batch')
        return json.dumps({'summary': rows[0]['path']})

    run = ModelRun('p', 'test', send)
    result = asyncio.run(analysis.summarize(run, pages, {}, ''))
    assert run.count == 4
    assert result['_summary_gap']['error_type'] == 'TimeoutError'
    assert result['_summary_batches'] == [
        {'batch': 1, 'paths': ['/0'], 'summary': '/0'},
        {'batch': 3, 'paths': ['/2'], 'summary': '/2'},
    ]
    assert '_batch_image_plans' not in result


def test_summary_batches_run_three_concurrently_and_merge_in_input_order(monkeypatch):
    original_batches = analysis.batches

    def controlled_batches(items, fits, max_items=None):
        rows = list(items)
        if rows and all('summary' in row for row in rows):
            return iter([rows])
        if max_items is None:
            return iter([[row] for row in rows])
        return original_batches(rows, fits, max_items)

    monkeypatch.setattr(analysis, 'batches', controlled_batches)
    pages = [{'stable_key': str(i), 'title': f'Page {i}', 'path': f'/{i}', 'purpose': 'verified'}
             for i in range(3)]
    active = peak = 0
    module_completion = []
    merge_inputs = []
    progress = []

    async def send(msg):
        nonlocal active, peak
        body = json.loads(msg[1]['content'])
        modules = body['modules']
        if 'summary' in modules[0]:
            merge_inputs.extend(item['summary'] for item in modules)
            return '{"summary":"merged"}'
        active += 1
        peak = max(peak, active)
        path = modules[0]['path']
        await asyncio.sleep({'/0': 0.03, '/1': 0.02, '/2': 0.001}[path])
        module_completion.append(path)
        active -= 1
        return json.dumps({'summary': path})

    result = asyncio.run(analysis.summarize(ModelRun('p', 'test', send), pages, {}, '',
                                             progress=lambda **state: progress.append(state)))
    assert peak == 3
    assert module_completion == ['/2', '/1', '/0']
    assert merge_inputs == ['/0', '/1', '/2']
    assert result['summary'] == 'merged'
    assert any(state.get('summary_total') == 3 for state in progress)
    assert any(state.get('stage') == 'merging' for state in progress)



    replies = iter(['{}', '{"summary":{"text":"不是字符串"}}', '{"summary":"  "}'])

    async def send(msg):
        return next(replies)

    run = ModelRun('p', 'test', send)
    result = asyncio.run(analysis.summarize(run, [{'path': '/'}], {}, ''))
    assert result['summary'] == ''
    assert result['_summary_gap']['kind'] == 'batches'
    assert result['_summary_gap']['failed_batches'] == [{'batch': 1, 'paths': ['/']}]
    assert run.count == 3


def test_summary_records_relay_errors_without_retrying_them():
    async def send(msg):
        raise HTTPException(524, '中继超时')

    run = ModelRun('p', 'test', send)
    result = asyncio.run(analysis.summarize(run, [{'path': '/'}], {}, ''))
    assert result['_summary_gap']['failed_batches'] == [{'batch': 1, 'paths': ['/']}]
    assert run.count == 1


def test_source_root_is_static_mount(tmp_path):
    root = tmp_path / 'static'
    (root / 'vendor').mkdir(parents=True)
    deps = ['style.css', 'app.js']
    for name in [*deps, 'vendor/design-canvas.js']:
        (root / name).touch()
    (root / 'generated.js').write_bytes(b'x' * 1001)
    (root / 'index.html').write_text(
        '<link rel="stylesheet" href="/static/style.css?v=123">'
        '<script src="/static/app.js"></script>'
        '<script src="/static/vendor/design-canvas.js?v=123"></script>'
        '<script src="./generated.js"></script>'
        '<script src="/static-old/app.js"></script>')
    info = Index.scan(root).files['index.html']
    assert info['deps'] == deps
    assert [gap['ref'] for gap in info['gaps']] == ['/static-old/app.js']


def test_panel_requires_only_its_own_literal_assets_and_shared_assets(tmp_path):
    (tmp_path / 'index.html').write_text('''
        <link rel="stylesheet" href="shared.css">
        <section id="onePanel">
            <link rel="stylesheet" href="one.css">
        </section>
        <section id="twoPanel">
            <script src="scripts/two.js"></script>
            <link rel="stylesheet" href="missing.css">
            <script src="https://example.com/external.js"></script>
        </section>
    ''')
    (tmp_path / 'scripts').mkdir()
    (tmp_path / 'scripts/two.js').write_text("import './nested.js';")
    (tmp_path / 'scripts/nested.js').touch()
    for path in ('shared.css', 'one.css'):
        (tmp_path / path).touch()
    index = Index.scan(tmp_path)
    one, two = index.entries()
    reasons, gaps = index.selection(one, [one, two])
    assert set(reasons) == {'index.html', 'shared.css', 'one.css'}
    assert gaps == []
    reasons, gaps = index.selection(two, [one, two])
    assert set(reasons) == {'index.html', 'shared.css', 'scripts/two.js', 'scripts/nested.js'}
    assert [gap['ref'] for gap in gaps] == ['missing.css']
    all_reasons, all_gaps = index.selection(one | {'panelId': ''}, [one, two])
    assert set(all_reasons) == set(reasons) | {'one.css'}
    assert all_gaps == gaps


def test_nested_static_dependency_and_saved_evidence(tmp_path):
    static = tmp_path / 'frontend' / 'static'
    canvas = static / 'scripts' / 'canvas.js'
    canvas.parent.mkdir(parents=True)
    canvas.write_text('function canvas() {}')
    (static / 'index.html').write_text('<script src="/static/scripts/canvas.js?v=123"></script>')
    index = Index.scan(tmp_path)
    assert index.files['frontend/static/index.html']['deps'] == ['frontend/static/scripts/canvas.js']
    evidence = ['`frontend/static/index.html`：入口；`data/projects.json` 是保存记录。',
                'frontend/static/scripts/canvas.js 第 3 节：画布。', '流程诊断：`#design` 是面板。',
                '`missing.js`：尚未恢复']
    page = analysis.resolve_saved(index, {'path': '/', 'evidence': evidence})
    assert set(page['sources']) == {'frontend/static/index.html', 'frontend/static/scripts/canvas.js', 'missing.js'}
    assert any(g['path'] == 'missing.js' for g in index.selection(page, [page])[1])


@pytest.mark.parametrize('row,field,reason', [
    ({'title': '标题'}, 'route', '缺少'),
    ({'route': '', 'title': '标题'}, 'route', '空白'),
    ({'path': 12, 'title': '标题'}, 'route', '回退取 path 时，类型不对'),
    ({'route': ' ' + 'a' * 300, 'title': '标题'}, 'route', '超长'),
    ({'route': '/'}, 'title', '缺少'),
    ({'route': '/', 'title': '\t'}, 'title', '空白'),
    ({'route': '/', 'title': ['私密样例']}, 'title', '类型不对'),
    ({'route': '/', 'title': '私密样例', 'panelId': None}, 'panelId', '类型不对'),
    ('私密样例', '条目', '类型不对'),
])
def test_local_candidate_location_still_rejects_the_batch(tmp_path, caplog, row, field, reason):
    (tmp_path / 'index.html').write_text('<main>首页</main>')
    index = Index.scan(tmp_path)
    good = index.entries()
    run = ModelRun('p', 'test', None)
    with caplog.at_level('INFO'), pytest.raises(HTTPException) as exc:
        analysis.reconcile(index, good, good + [row], log=run.log)
    assert exc.value.status_code == 502
    assert exc.value.detail.startswith(f'本地候选第 2 条，字段 {field}：')
    assert reason in exc.value.detail
    event = json.loads(caplog.records[-1].message)
    assert (event['candidate_source'], event['candidate_index'], event['field']) == ('本地', 2, field)
    assert reason in event['reason']
    assert '私密样例' not in caplog.text + exc.value.detail


def test_model_field_errors_are_skipped_without_discarding_local_inventory(tmp_path, caplog):
    (tmp_path / 'index.html').write_text('<main>首页</main>')
    index = Index.scan(tmp_path)
    good = index.entries()
    broken = [
        {'title': '标题'},
        {'route': '', 'title': '标题'},
        {'route': '/', 'title': '\t'},
        '私密样例',
    ]
    run = ModelRun('p', 'test', None)
    skipped = []
    with caplog.at_level('INFO'):
        pages = analysis.reconcile(index, good + broken, good, log=run.log, skipped=skipped)
    assert [page['path'] for page in pages] == ['/']
    assert '私密样例' not in caplog.text
    assert sum(item.get('kind') == 'model_summary' for item in skipped) == 1


def test_discovery_skips_verified_panels_from_real_scan(tmp_path):
    (tmp_path / 'index.html').write_text('''
        <title>首页</title>
        <a href="#independentPanel">模块</a><a href="#tab">定位</a><a href="#inventory">盘点</a>
        <main><h1>首页</h1>
            <section id="groupPanel"><div id="tab" role="tabpanel">页内标签</div></section>
            <section id="independentPanel">独立模块</section>
        </main>
        <section id="unknownPanel">归属未知</section>
    ''')
    (tmp_path / 'standalone.html').write_text('<title>独立页</title><main id="standalonePanel">独立页</main>')
    index = Index.scan(tmp_path)
    previews, reports = [], []

    async def send(messages):
        if any(row['source'] == 'index.html' for row in json.loads(messages[1]['content'])['structure']):
            assert [item['path'] for item in reports[0]] == ['/#groupPanel', '/#tab']
            return json.dumps({'pages': [
                {'path': '/index.html#tab', 'title': '模型重新提名，无需重复计数'},
                {'path': '/#/orders', 'title': '订单路由', 'sources': ['index.html']},
                {'route': '/#inventory', 'panelId': 'groupPanel', 'title': '盘点', 'sources': ['index.html']},
                {'path': '/#inventory#tab', 'title': '重复的标签', 'sources': ['index.html']},
                {'path': '/#unverified#tab', 'title': '归属未知的路由', 'sources': ['index.html']},
            ]})
        return '{"pages": []}'

    pages, _ = asyncio.run(analysis.discover(
        ModelRun('p', 'inventory_full', send), index, {'language': '中文'},
        on_batch=previews.append, on_skipped=reports.append,
    ))
    kept = {'/', '/#independentPanel', '/#unknownPanel', '/standalone.html#standalonePanel'}
    assert {page['path'] for page in previews[0]} == kept
    assert {page['path'] for page in pages} == kept | {'/#/orders', '/#inventory', '/#unverified#tab'}
    assert len(reports) == 2
    assert {item['path'] for item in reports[1]} == {'/#groupPanel', '/#tab', '/#inventory#groupPanel', '/#inventory#tab'}
    assert len(reports[1]) == 4
    assert all('index.html' in item['reason'] for item in reports[1])


def test_frontloom_shell_keeps_home_and_five_stages_and_records_redundant_entries(tmp_path, caplog):
    source = Path(__file__).resolve().parents[1] / 'frontloom' / 'static' / 'index.html'
    (tmp_path / 'index.html').write_bytes(source.read_bytes())
    index = Index.scan(tmp_path)
    skipped = []
    aliases = {'/#projectHistory': '/#setup', '/#project': '/#setup', '/#briefs': '/#inventory', '/#design-review': '/#design', '/#implementationReview': '/#implementation'}
    proposals = [{'path': path, 'title': path, 'sources': ['index.html']} for path in aliases]
    run = ModelRun('p', 'test', None)
    with caplog.at_level('INFO'):
        pages = analysis.reconcile(index, proposals, index.entries(), skipped=skipped, log=run.log)
    aliases.pop('/#design-review')
    routes = ['/', '/#setup', '/#inventory', '/#spec', '/#design', '/#design-review', '/#implementation']
    assert {page['route'] for page in index.entries() if not page['panelId']} == set(routes)
    assert {page['path'] for page in pages} == set(routes)
    panels = [item for item in skipped if not item.get('kind')]
    assert len(panels) == 10
    assert {item['path'] for item in panels} >= {'/#briefsPagePanel', '/#canvasPanel', '/#implementationSkippedPanel'}
    assert {item['path']: item['canonical_path'] for item in skipped if item.get('kind') == 'route_alias'} == aliases
    events = [json.loads(record.message) for record in caplog.records]
    assert {event['path']: event['canonical_path'] for event in events if event['skipped'] == 'route_alias'} == aliases


def test_discovery_isolates_workflow_routes_from_slow_panel_analysis(tmp_path):
    (tmp_path / 'README.md').write_text('No routes')
    links = ''.join(f'<a href="#step{i}" aria-current="step">Step {i}</a>' for i in range(6))
    (tmp_path / 'index.html').write_text(f'<main>Home</main><nav>{links}</nav>')
    groups = []

    async def send(msg):
        row, = json.loads(msg[1]['content'])['structure']
        assert row['source'] == 'index.html'
        if 'hash_routes' not in row:
            raise TimeoutError
        groups.append(row['hash_routes'])
        return json.dumps({'pages': [dict(route=row['file_route'] + fragment, title=title,
                                          sources=[row['source']], recommended=True)
                                     for fragment, title in row['hash_routes'].items()]})

    pages, _ = asyncio.run(analysis.discover(ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}))
    assert [len(group) for group in groups] == [3, 3]
    assert {p['route'] for p in pages if p.get('recommended')} == {f'/#step{i}' for i in range(6)}


def test_step_navigation_keeps_named_routes_without_promoting_toc_links(tmp_path):
    (tmp_path / 'index.html').write_text('''
        <title>Home</title><main><h1>Home</h1></main>
        <nav aria-label="Workflow">
            <a href="#first" aria-current="step"><span>First step</span></a>
            <a href="#second" aria-label="Second step"></a>
            <a href="#statusPanel">Status</a>
        </nav>
        <nav aria-label="Contents"><a href="#chapter" aria-current="location">Chapter</a></nav>
        <a href="#project">Unrelated link on this site</a>
    ''')
    index = Index.scan(tmp_path)
    assert index.files['index.html']['hash_routes'] == {'#first': 'First step', '#second': 'Second step'}
    assert 'hash_aliases' not in index.files['index.html']
    assert {page['route'] for page in index.entries()} == {'/', '/#first', '/#second'}


def test_semantic_page_and_controlled_panel_titles_precede_short_labels_and_site_title(tmp_path):
    (tmp_path / 'index.html').write_text('''
      <title>Front Loom — 前端设计工作台</title>
      <a href="#inventory" aria-controls="inventoryPanel" data-inventory-route="盘点">盘点</a>
      <main><section id="inventoryPanel" aria-labelledby="inventoryTitle"><h1 id="inventoryTitle">源码盘点</h1></section>
      <section id="implementationChecksPanel"><button aria-controls="implementationChecksPanel">检查结果</button></section></main>
    ''')
    info = Index.scan(tmp_path).files['index.html']
    assert info['panels']['inventoryPanel'] == '源码盘点'
    assert info['panels']['implementationChecksPanel'] == '检查结果'
    assert info['hash_routes']['#inventory'] == '盘点'
    assert next(row for row in Index.scan(tmp_path).entries() if row['panelId'] == 'inventoryPanel')['title'] == '源码盘点'


def test_inventory_skipped_rows_render_a_separator_between_route_and_reason():
    script = (Path(__file__).parents[1] / 'frontloom/static/inventory.js').read_text()
    assert "node('span', ` · ${reason}`)" in script


def test_unverified_aliases_and_independent_hash_routes_are_preserved(tmp_path):
    (tmp_path / 'index.html').write_text('''
        <title>Home</title><main><h1>Home</h1></main>
        <a href="#setup" data-inventory-route="Setup">Setup</a>
        <a href="#same" data-inventory-route="Independent" data-inventory-alias-for="#setup">Independent</a>
        <a href="#other" data-inventory-alias-for="#missing">Other</a>
        <a href="#/orders" data-inventory-alias-for="#setup">Orders</a>
    ''')
    index = Index.scan(tmp_path)
    proposals = [{'path': '/#other', 'title': 'Other', 'sources': ['index.html']}]
    skipped = []
    pages = analysis.reconcile(index, proposals, index.entries(), skipped=skipped)
    assert {page['path'] for page in pages} == {'/', '/#setup', '/#same', '/#other', '/#/orders'}
    assert skipped == []


def test_candidate_route_boundary_and_fragment(tmp_path):
    (tmp_path / 'index.html').write_text('<main><section id="cartPanel"></section></main>')
    index = Index.scan(tmp_path)
    rows = [{'route': '', 'path': '/' + 'a' * 299, 'title': '长' * 301, 'sources': ['index.html']},
            {'path': '/#cartPanel', 'title': '购物车', 'panelId': None}]
    pages = analysis.reconcile(index, rows, index.entries())
    assert [(p['path'], p['panelId']) for p in pages] == [(rows[0]['path'], ''), ('/#cartPanel', 'cartPanel')]


@pytest.mark.parametrize('markup,title', [
    ('<title>订单</title><h1>详情</h1>', '订单'), ('<main><h1>详情</h1></main>', '详情'), ('<main></main>', 'orders'),
])
def test_discover_repairs_blank_title_locally(tmp_path, markup, title):
    (tmp_path / 'orders.html').write_text(markup)

    async def send(msg):
        assert 'structure' in json.loads(msg[1]['content'])
        return json.dumps({'pages': [{'path': '/orders.html', 'title': ' \t', 'recommended': True}]})

    pages, repaired = asyncio.run(analysis.discover(ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}))
    assert repaired == 1
    assert len(pages) == 1 and pages[0]['title'] == title and pages[0]['recommended']


def test_discover_skips_unverifiable_model_rows_and_keeps_local_inventory(tmp_path):
    (tmp_path / 'index.html').write_text('<title>Home</title><main>Home</main>')
    skipped = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        assert 'structure' in body
        return json.dumps({'pages': [
            {'route': '/', 'title': 'Home', 'sources': ['index.html']},
            {'route': '', 'title': 'Broken route', 'sources': ['index.html']},
            {'route': '/untitled', 'title': ' ', 'sources': ['index.html']},
            {'route': '/typed', 'title': 3, 'sources': ['index.html']},
            'not-an-object',
        ]})

    pages, repaired = asyncio.run(analysis.discover(
        ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'},
        on_skipped=skipped.extend))

    assert repaired == 1
    assert [page['path'] for page in pages] == ['/', '/untitled']
    assert pages[0]['sources'] == ['index.html']
    assert sum(item.get('kind') == 'model_summary' for item in skipped) == 1


@pytest.mark.parametrize('reply', ['{"title":"组合页"}', 'not json', '{"title":" "}'])
def test_discover_repairs_only_blank_candidate_once(tmp_path, reply):
    sources = ['a.js', 'b.js']
    (tmp_path / 'a.js').write_text('import "./b.js";')
    (tmp_path / 'b.js').touch()
    rows = [dict(route=f'/{n}', title=str(n), sources=sources) for n in range(15)]
    rows[-1]['title'] = '\t'
    calls = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        calls.append(body)
        if 'structure' in body:
            return json.dumps({'pages': rows})
        assert body == {'route': '/14', 'panelId': '', 'sources': sources}
        return reply

    pages, repaired = asyncio.run(analysis.discover(
        ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}))
    if '组合页' in reply:
        assert repaired == 1
        assert [p['title'] for p in pages] == [str(n) for n in range(14)] + ['组合页']
    else:
        # 标题补全失败只丢掉这一条模型行，本地已扫到的其余路由仍然保留。
        assert repaired == 0
        assert [p['title'] for p in pages] == [str(n) for n in range(14)]
    assert len(calls) == 2


def test_discover_keeps_candidates_when_one_structure_batch_is_interrupted(tmp_path):
    for number in range(100):
        (tmp_path / f'page-{number}.html').write_text(f'<title>页面 {number}</title><main>内容</main>')

    calls = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        calls.append(body['structure'])
        assert len(body['structure']) <= 2
        sources = [row['source'] for row in body['structure']]
        if len(calls) == 2:
            raise HTTPException(502, '模型生成中断，已重试 1 次。读取上游数据流时连接中断。')
        return json.dumps({'pages': [
            {'path': f'/{source}', 'title': source, 'sources': [source]}
            for source in sources
        ]})

    pages, repaired = asyncio.run(analysis.discover(
        ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}))

    assert len(calls) > 2
    assert repaired == 0
    assert pages
    assert all(page['sources'] for page in pages)


def test_discover_reports_only_when_all_structure_batches_are_interrupted(tmp_path):
    (tmp_path / 'page.html').write_text('<title>页面</title><main>内容</main>')

    async def send(msg):
        raise HTTPException(502, '模型生成中断，已重试 1 次。读取上游数据流时连接中断。')

    with pytest.raises(HTTPException, match='候选识别请求均中断'):
        asyncio.run(analysis.discover(
            ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}))



def test_analyze_page_reads_independent_chunks_concurrently(tmp_path, caplog):
    (tmp_path / 'index.html').write_text('<title>Home</title><main>Home</main><script src="large.js"></script>')
    (tmp_path / 'large.js').write_text('const values = [\n' + ('"value",\n' * 5000) + '];')
    root = tmp_path
    index = Index.scan(root)
    page = analysis.reconcile(index, [], index.entries())[0]
    active = peak = 0

    async def send(msg):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        body = json.loads(msg[1]['content'])
        active -= 1
        return json.dumps({'observations': [dict(ref=chunk['ref'], purpose='verified') for chunk in body['chunks']]})

    async def exercise():
        run = ModelRun('p', 'test', send, log_directory=tmp_path / 'logs')
        attempt = analysis.Attempt(tmp_path / 'cache', 'task')
        await analysis.analyze_page(run, index, root, page, [page], {'language': '中文'}, attempt,
                                    analysis.SourceCache(tmp_path / 'cache'), asyncio.Semaphore(8))

    with run_logs.span(tmp_path / 'logs', '盘点', 'p', 'workspace', 'inventory') as parent:
        with caplog.at_level('INFO'):
            asyncio.run(exercise())
    assert peak > 1
    events = [json.loads(record.getMessage()) for record in caplog.records if 'candidate_' in record.getMessage()]
    assert [event['event'] for event in events] == ['candidate_started', 'candidate_completed']
    assert events[0]['candidate_id'] == events[1]['candidate_id']
    assert events[0]['chunk_ids'] == events[1]['chunk_ids']
    assert events[1]['completed_at'] and events[1]['elapsed_ms'] >= 0
    saved = [json.loads(line) for path in (tmp_path / 'logs').glob('run-*.jsonl') for line in path.read_text().splitlines()]
    persisted = [event for event in saved if event.get('event') in {'candidate_started', 'candidate_completed'}]
    assert [event['event'] for event in persisted] == ['candidate_started', 'candidate_completed']
    assert all(event['run_id'] == parent['run_id'] for event in persisted)
    assert persisted[0]['chunk_ids'] == persisted[1]['chunk_ids']


def test_candidate_deadline_returns_partial_facts_as_incomplete(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    root.mkdir()
    first_body = ('a' * 89 + '\n') * 50
    second_body = ('b' * 89 + '\n') * 50
    (root / 'index.html').write_text(first_body + second_body)
    index = Index.scan(root)
    page = {'stable_key': 'deadline-candidate', 'path': '/', 'route': '/', 'panelId': '',
            'title': 'Home', 'sources': ['index.html']}
    chunks = [
        {'ref': '0:0:4500', 'path': 'index.html', 'range': [0, 4500], 'lines': [1, 50], 'content': first_body},
        {'ref': '0:4500:9000', 'path': 'index.html', 'range': [4500, 9000], 'lines': [51, 100], 'content': second_body},
    ]
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))
    release = asyncio.Event()
    calls = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        chunk = body['chunks'][0]
        calls.append(chunk['ref'])
        if chunk['ref'] == '0:4500:9000':
            await release.wait()
        return json.dumps({'observations': [{'ref': chunk['ref'], 'purpose': 'verified first half',
                                             'features': ['retained']}]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'deadline-task')
        deadline = asyncio.get_running_loop().time() + 0.05
        cache = analysis.SourceCache(tmp_path / 'cache')
        run = ModelRun('p', 'test', send)
        limiter = asyncio.Semaphore(1)
        task = {'language': '中文'}
        result = await analysis.analyze_page(
            run, index, root, page, [page], task, attempt, cache, limiter, deadline=deadline)
        assert result['analysis_status'] == 'incomplete'
        assert result['features'] == ['retained']
        assert result['source_coverage']['files']['index.html']['read'] == [[0, 4500]]
        assert result['source_coverage']['files']['index.html']['missing'] == [[4500, 9000]]
        release.set()
        later = page | {'stable_key': 'later-candidate', 'path': '/#later'}
        resumed = await analysis.analyze_page(run, index, root, later, [page, later], task, attempt, cache, limiter)
        assert resumed['confidence'] == 'source-verified'
        assert calls == ['0:0:4500', '0:4500:9000']

    asyncio.run(exercise())


def test_read_source_batch_cancels_request_at_timeout(monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.01)
    cancelled = asyncio.Event()
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}

    async def send(msg):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async def exercise():
        started = asyncio.get_running_loop().time()
        with pytest.raises(HTTPException, match='源码片请求超过 0.01 秒') as caught:
            await analysis.read_source_batch(ModelRun('p', 'test', send), [], 'index.html', [chunk])
        elapsed = asyncio.get_running_loop().time() - started
        assert caught.value.status_code == 504
        assert cancelled.is_set()
        assert elapsed < 0.2

    asyncio.run(exercise())


def test_read_source_batch_rereads_local_timeout_once_then_accepts_success(monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.005)
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        if calls == 1:
            await asyncio.sleep(0.02)
        return json.dumps({'observations': [{'ref': chunk['ref'], 'purpose': 'verified'}]})

    result = asyncio.run(analysis.read_source_batch(ModelRun('p', 'test', send), [], 'index.html', [chunk]))
    assert result[chunk['ref']]['purpose'] == 'verified'
    assert calls == 2


def test_source_cache_total_deadline_bounds_reread_wait_and_cancels_leaf(tmp_path, monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.01)
    monkeypatch.setattr(analysis, 'SOURCE_CHUNK_TOTAL_TIMEOUT_SECONDS', 0.025)
    cancellations = 0
    events = []
    chunk = {'ref': '0:0:600', 'path': 'index.html', 'range': [0, 600], 'lines': [1, 1], 'content': 'x' * 600}

    async def send(msg):
        nonlocal cancellations
        try:
            await asyncio.Event().wait()
        finally:
            cancellations += 1

    async def exercise():
        started = asyncio.get_running_loop().time()
        run = ModelRun('p', 'test', send)
        run.log = lambda **fields: events.append(fields)
        with pytest.raises(HTTPException) as caught:
            await analysis.SourceCache(tmp_path).analyze(run, [chunk], {}, asyncio.Semaphore(1))
        assert caught.value.status_code == 504
        assert asyncio.get_running_loop().time() - started < 0.2

    asyncio.run(exercise())
    assert cancellations == 2
    assert not any(event.get('event') == 'source_chunk_split' for event in events)


def test_source_cache_deadline_bounds_waiting_for_request_capacity(tmp_path, monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_CHUNK_TOTAL_TIMEOUT_SECONDS', 0.01)
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        return '{}'

    async def exercise():
        with pytest.raises(HTTPException, match='源码片分析超过 0.01 秒总时限') as caught:
            await analysis.SourceCache(tmp_path).analyze(ModelRun('p', 'test', send), [chunk], {}, asyncio.Semaphore(0))
        assert caught.value.status_code == 504
        assert calls == 0

    asyncio.run(exercise())


def test_read_source_batch_does_not_retry_relay_connection_failures():
    calls = 0
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}

    async def send(msg):
        nonlocal calls
        calls += 1
        raise HTTPException(504, '连接模型中继失败')

    with pytest.raises(HTTPException, match='连接模型中继失败'):
        asyncio.run(analysis.read_source_batch(ModelRun('p', 'test', send), [], 'index.html', [chunk]))
    assert calls == 1


def test_read_source_batch_retries_once_after_timeout(monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.001)
    calls = 0
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}

    async def send(msg):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.02)
        return '{}'

    with pytest.raises(HTTPException, match='补读一次后仍失败') as caught:
        asyncio.run(analysis.read_source_batch(ModelRun('p', 'test', send), [], 'index.html', [chunk]))
    assert caught.value.status_code == 504
    assert calls == 2


def test_source_cache_bounds_large_chunk_fallback_to_one_split(tmp_path, monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.001)
    cache = analysis.SourceCache(tmp_path)
    task = {'language': '中文'}
    chunk = {'ref': '0:0:6000', 'path': 'index.html', 'range': [0, 6000], 'lines': [1, 1], 'content': 'x' * 6000}
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.02)
        return '{}'

    async def exercise():
        run = ModelRun('p', 'test', send)
        first, second = await asyncio.gather(
            cache.analyze(run, [chunk], task, asyncio.Semaphore(8)),
            cache.analyze(run, [chunk], task, asyncio.Semaphore(8)),
            return_exceptions=True,
        )
        assert isinstance(first, HTTPException) and isinstance(second, HTTPException)
        assert '补读一次后仍失败' in first.detail
        assert calls == 5  # 大片一次，两个子区间各最多两次；两个候选共享请求。

    asyncio.run(exercise())


def test_analyze_page_continues_after_failed_batch_to_cover_shared_files(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    root.mkdir()
    (root / 'index.html').write_text('x' * 100)
    index = Index.scan(root)
    page = {'stable_key': 'continues-after-gap', 'path': '/', 'route': '/', 'panelId': '',
            'title': 'Home', 'sources': ['index.html']}
    chunks = [
        {'ref': f'0:{i * 10}:{(i + 1) * 10}', 'path': 'index.html',
         'range': [i * 10, (i + 1) * 10], 'lines': [1, 1], 'content': 'x' * 10}
        for i in range(10)
    ]
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))

    class Cache:
        async def analyze(self, run, requested, task, limiter, **kwargs):
            chunk = requested[0]
            if chunk['ref'] == chunks[0]['ref']:
                error = HTTPException(504, 'source timed out')
                error.failed_dependency = {'path': chunk['path'], 'ref': chunk['ref'], 'range': chunk['range']}
                raise error
            return {chunk['ref']: {'purpose': 'verified', 'features': [chunk['ref']]}}

    result = asyncio.run(analysis.analyze_page(
        ModelRun('p', 'test', lambda _: None), index, root, page, [page], {'language': '中文'},
        analysis.Attempt(tmp_path / 'cache', 'task'), Cache(), asyncio.Semaphore(8)))

    assert result['analysis_status'] == 'incomplete'
    assert result['source_coverage']['files']['index.html']['read'] == [chunk['range'] for chunk in chunks[1:]]
    assert result['source_coverage']['files']['index.html']['missing'] == [[0, 10]]
    assert len(result['evidence_refs']) == 9


def test_source_cache_does_not_recursively_split_an_unbudgeted_timeout(tmp_path, monkeypatch):
    cache = analysis.SourceCache(tmp_path)
    task = {'language': '中文'}
    chunk = {'ref': '0:0:1024', 'path': 'index.html', 'range': [0, 1024],
             'lines': [1, 1], 'content': 'x' * 1024}

    async def read(run, msg, page, requested, *, deadline=None):
        raise HTTPException(504, '源码片请求超过 60 秒，重试预算已用尽。')

    monkeypatch.setattr(analysis, 'read_source_batch', read)

    async def exercise():
        with pytest.raises(HTTPException) as caught:
            await cache.analyze(ModelRun('p', 'test', lambda _: None), [chunk], task, asyncio.Semaphore(8))
        assert caught.value.partial_chunks == []
        assert [item['range'] for item in caught.value.failed_dependencies] == [[0, 1024]]

    asyncio.run(exercise())


def test_source_cache_deadline_returns_cached_descendant_facts(tmp_path):
    cache = analysis.SourceCache(tmp_path)
    task = {'language': '中文'}
    chunk = {'ref': '0:0:1024', 'path': 'index.html', 'range': [0, 1024],
             'lines': [1, 1], 'content': 'x' * 1024}
    left, _ = cache._split(chunk, 0)
    first_leaf, _ = cache._split(left, 1)
    cache._save(cache._key(first_leaf, task), {'purpose': 'verified leaf', 'features': ['kept']})

    async def exercise():
        async def send(_):
            await asyncio.sleep(1)

        run = ModelRun('p', 'test', send)
        deadline = asyncio.get_running_loop().time() - 1
        with pytest.raises(HTTPException) as caught:
            await cache.analyze(run, [chunk], task, asyncio.Semaphore(1), deadline=deadline)
        assert [item['range'] for item in caught.value.partial_chunks] == [[0, 256]]
        assert [item['range'] for item in caught.value.failed_dependencies] == [
            [256, 512], [512, 768], [768, 1024]]

    asyncio.run(exercise())


def test_source_cache_does_not_recursively_split_timeout_after_reread(tmp_path, monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.001)
    cache = analysis.SourceCache(tmp_path)
    chunk = {'ref': '0:28870:32574', 'path': 'frontloom/static/app.js',
             'range': [30972, 32574], 'lines': [1, 1], 'content': 'x' * 1602}
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.02)
        return '{}'

    async def exercise():
        with pytest.raises(HTTPException, match='补读一次后仍失败'):
            await cache.analyze(ModelRun('p', 'test', send), [chunk], {'language': '中文'}, asyncio.Semaphore(8))
        assert calls == 2

    asyncio.run(exercise())


def test_source_cache_does_not_split_previous_timeout_leaf_after_reread(tmp_path, monkeypatch):
    monkeypatch.setattr(analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.001)
    cache = analysis.SourceCache(tmp_path)
    chunk = {'ref': '0:43257:47595.split1b.split2b', 'path': 'frontloom/static/index.html',
             'range': [46770, 47595], 'lines': [1, 1], 'content': 'x' * 825}
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.02)
        return '{}'

    async def exercise():
        with pytest.raises(HTTPException, match='补读一次后仍失败'):
            await cache.analyze(ModelRun('p', 'test', send), [chunk], {'language': '中文'}, asyncio.Semaphore(8))
        assert calls == 2

    asyncio.run(exercise())


def test_source_cache_batches_chunks_and_shares_batch_across_candidates(tmp_path):
    cache = analysis.SourceCache(tmp_path)
    chunks = [
        {'ref': f'0:{i}:{i+4}', 'path': 'index.html', 'range': [i, i + 4],
         'lines': [1, 1], 'content': 'abcd'} for i in (0, 10, 20)
    ]
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        body = json.loads(msg[1]['content'])
        return json.dumps({'observations': [
            {'ref': chunk['ref'], 'purpose': 'verified'} for chunk in body['chunks']
        ]})

    async def exercise():
        run = ModelRun('p', 'test', send)
        limiter = asyncio.Semaphore(8)
        results = await asyncio.gather(
            cache.analyze(run, chunks, {'language': 'en'}, limiter),
            cache.analyze(run, chunks, {'language': 'en'}, limiter),
        )
        assert calls == 1
        assert len(results[0]) == len(results[1]) == 3
        assert cache.stats['requests'] == 1
        assert cache.stats['shared_waits'] == 3
        assert cache.stats['cache_hits'] == 0

    asyncio.run(exercise())


def test_source_cache_batch_failure_isolated_and_failed_chunk_not_cached(tmp_path, monkeypatch):
    cache = analysis.SourceCache(tmp_path)
    chunks = [
        {'ref': label, 'path': 'index.html', 'range': [i, i + 4],
         'lines': [1, 1], 'content': content}
        for label, i, content in [('good', 0, 'good'), ('bad', 10, 'fail')]
    ]
    calls = []

    async def read(run, msg, page, requested, *, deadline, **kwargs):
        calls.append([chunk['ref'] for chunk in requested])
        if len(requested) > 1:
            raise HTTPException(502, 'batch rejected')
        chunk, = requested
        if chunk['ref'] == 'bad':
            raise HTTPException(502, 'bad chunk')
        return {'good': {'features': ['verified']}}

    monkeypatch.setattr(analysis, 'read_source_batch', read)

    async def exercise():
        with pytest.raises(HTTPException, match='bad chunk'):
            await cache.analyze(ModelRun('p', 'test', None), chunks, {}, asyncio.Semaphore(2))
        assert calls == [['good', 'bad'], ['good'], ['bad']]
        assert cache._load(cache._key(chunks[0], {})) == {'features': ['verified']}
        assert cache._load(cache._key(chunks[1], {})) is None

    asyncio.run(exercise())


def test_source_cache_closes_batched_read_on_task_shutdown(tmp_path):
    cache = analysis.SourceCache(tmp_path)
    chunks = [
        {'ref': f'0:{i}:{i+4}', 'path': 'index.html', 'range': [i, i + 4],
         'lines': [1, 1], 'content': 'abcd'} for i in (0, 10, 20)
    ]

    async def exercise():
        entered, cancelled = asyncio.Event(), asyncio.Event()

        async def send(_):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        task = asyncio.create_task(cache.analyze(
            ModelRun('p', 'test', send), chunks, {'language': 'en'}, asyncio.Semaphore(2)))
        await entered.wait()
        await cache.aclose()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled.is_set() and not cache.inflight and not cache.batch_jobs

    asyncio.run(exercise())


def test_source_cache_reuses_page_independent_facts_across_tasks(tmp_path):
    chunk = {'ref': 'chunk', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    cache = analysis.SourceCache(tmp_path, identity='same-source-version')
    assert cache._key(chunk, {'language': '中文', 'page_id': 'a'}) == cache._key(
        chunk, {'language': 'English', 'page_id': 'b'})


def test_source_cache_rate_limit_sets_cooldown_without_fanout(tmp_path, monkeypatch):
    cache = analysis.SourceCache(tmp_path)
    chunk = {'ref': 'limited', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    calls = 0

    async def read(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise HTTPException(429, 'not exposed')

    monkeypatch.setattr(analysis, 'read_source_batch', read)
    monkeypatch.setattr(analysis, '_rate_limit_until', 0.0)

    async def exercise():
        with pytest.raises(HTTPException) as caught:
            await cache.analyze(ModelRun('p', 'test', None), [chunk], {}, asyncio.Semaphore(1))
        assert caught.value.status_code == 429
        assert calls == 1
        assert analysis._rate_limit_until > asyncio.get_running_loop().time()

    asyncio.run(exercise())


def test_source_cache_key_isolated_by_model_identity_and_prompt_version(tmp_path, monkeypatch):
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    task = {'language': '中文'}
    first = analysis.SourceCache(tmp_path, identity='model-a')
    second = analysis.SourceCache(tmp_path, identity='model-b')
    assert first._key(chunk, task) != second._key(chunk, task)
    original = first._key(chunk, task)
    monkeypatch.setattr(analysis, 'SOURCE_SYSTEM', analysis.SOURCE_SYSTEM + ' prompt revision')
    assert first._key(chunk, task) != original


def test_source_cache_shares_failed_chunk_attempt_across_candidates(tmp_path):
    cache = analysis.SourceCache(tmp_path)
    calls = 0
    task = {'language': '中文'}
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}

    async def send(msg):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0)
        raise HTTPException(502, '模型生成中断。')

    async def exercise():
        run = ModelRun('p', 'test', send)
        limiter = asyncio.Semaphore(8)
        results = await asyncio.gather(
            cache.analyze(run, [chunk], task, limiter),
            cache.analyze(run, [chunk], task, limiter),
            return_exceptions=True,
        )
        assert all(isinstance(result, HTTPException) for result in results)
        assert all(result.failed_dependency == {
            'path': 'index.html', 'ref': chunk['ref'], 'range': chunk['range']
        } for result in results)
        assert calls == 1
        assert cache.stats == {"total": 2, "completed": 2, "cache_hits": 0,
                               "shared_waits": 1, "requests": 1, "failed": 2, "sampled_chunks": 0}

    asyncio.run(exercise())


def test_source_cache_retries_only_unverified_split_ranges(tmp_path, monkeypatch):
    cache = analysis.SourceCache(tmp_path)
    chunk = {'ref': 'first', 'path': 'index.html', 'range': [0, 600],
             'lines': [1, 1], 'content': 'x' * 600}
    calls = []

    async def read(run, msg, page, requested, *, deadline):
        part, = requested
        calls.append(part['range'])
        if part['range'] == [0, 600]:
            error = HTTPException(504, 'split allowed')
            error.allow_timeout_split = True
            raise error
        if part['range'] == [300, 600] and calls.count([300, 600]) == 1:
            raise HTTPException(504, 'timed out')
        return {part['ref']: {'features': [str(part['range'])]}}

    monkeypatch.setattr(analysis, 'read_source_batch', read)

    async def exercise():
        run = ModelRun('p', 'test', None)
        limiter = asyncio.Semaphore(2)
        with pytest.raises(HTTPException) as caught:
            await cache.analyze(run, [chunk], {}, limiter)
        assert [part['range'] for part in caught.value.partial_chunks] == [[0, 300]]
        assert [part['range'] for part in caught.value.failed_dependencies] == [[300, 600]]
        assert cache._load(cache._key(chunk, {})) is None
        later = chunk | {'ref': 'later'}
        result = await cache.analyze(run, [later], {}, limiter)
        assert result == {'later': {'features': ['[0, 300]', '[300, 600]']}}
        assert calls == [[0, 600], [0, 300], [300, 600], [300, 600]]

    asyncio.run(exercise())


def test_source_cache_closes_pending_reads_after_waiter_timeout(tmp_path):
    cache = analysis.SourceCache(tmp_path)
    chunk = {'ref': 'chunk', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}

    async def exercise():
        entered, cancelled = asyncio.Event(), asyncio.Event()

        async def send(_):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        limiter = asyncio.Semaphore(1)
        run = ModelRun('p', 'test', send)
        deadline = asyncio.get_running_loop().time() + 0.05
        with pytest.raises(HTTPException, match='页面等待共享源码片超时'):
            await cache.analyze(run, [chunk], {}, limiter, deadline=deadline)
        assert entered.is_set() and not cancelled.is_set()
        await cache.aclose()
        assert cancelled.is_set() and not cache.inflight
        assert not limiter.locked()

    asyncio.run(exercise())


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


@pytest.mark.parametrize('delta', [-1, 0, 1])
def test_shared_exact_merge_budget(delta):
    from frontloom.source_requests import messages

    prompt = 'write 合并以下全部章节，保留每条用户约束及证据，不新增要求。'
    overhead = size(messages(prompt, {'chapters': ['', '']}))
    drafts = iter(['x' * 12000, 'y' * (DOCUMENT_LIMIT - overhead - 12000 + delta)])
    stages = []

    async def send(msg):
        assert size(msg) <= DOCUMENT_LIMIT
        if 'sections' in json.loads(msg[1]['content']):
            return next(drafts)
        if '精简本组' in msg[0]['content']:
            stages.append('reduce')
            return 'compact'
        stages.append('merge')
        if delta <= 0:
            assert size(msg) == DOCUMENT_LIMIT + delta
        return 'final'

    run = ModelRun('p', 'shared', send)
    assert asyncio.run(markdown(run, 'shared_brief', 'write', ['z' * 16000] * 2, require_merge=True)) == 'final'
    assert stages == (['reduce', 'reduce'] if delta > 0 else []) + ['merge']


@pytest.mark.parametrize('mode', ['success', 'limit', 'page'])
def test_shared_reduction_rounds_and_page_fallback(mode):
    calls = []
    draft = '界' * 5000

    async def send(msg):
        assert size(msg) <= DOCUMENT_LIMIT
        body = json.loads(msg[1]['content'])
        if 'sections' in body:
            return draft
        if '精简本组' in msg[0]['content']:
            calls.append('reduce')
            if mode == 'success' and len(calls) > 2:
                return 'short'
            return body['chapters'][0][:-1]
        assert body['chapters'] == ['short', 'short']
        return 'final'

    run = ModelRun('p', 'doc', send)
    result = markdown(run, 'doc', 'write', ['x' * 16000] * 2, require_merge=mode != 'page')
    if mode == 'limit':
        with pytest.raises(SharedBriefMergeBlocked, match='已保留分片材料') as blocked:
            asyncio.run(result)
        assert len(blocked.value.fragments) == 2
        assert all(fragment['content'] == draft for fragment in blocked.value.fragments)
        assert run.count == 2 + 3 * 2
    elif mode == 'page':
        assert asyncio.run(result) == draft + '\n\n' + draft
        assert run.count == 2
    else:
        assert asyncio.run(result) == 'final'
        assert run.count == 2 + 2 * 2 + 1


def test_shared_markdown_retains_successful_fragment_when_peer_batch_fails():
    completed = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        if 'sections' not in body:
            raise AssertionError('merge must not run after a blocked source batch')
        rows = body['sections']
        if 'block-me' in str(rows):
            raise HTTPException(422, 'synthetic batch block')
        completed.append(rows)
        return '## Evidence-based design tokens\\nVerified material survives.'

    run = ModelRun('p', 'shared', send)
    context = {'a': 'verified source ' * 1000, 'b': 'block-me ' * 1300}
    with pytest.raises(SharedBriefMergeBlocked) as blocked:
        asyncio.run(markdown(run, 'shared_brief', 'write', context, require_merge=True))
    fragments = blocked.value.fragments
    assert len(fragments) == 1
    assert isinstance(blocked.value.__cause__, HTTPException)
    assert blocked.value.__cause__.status_code == 422
    assert blocked.value.__cause__.detail == 'synthetic batch block'
    assert 'Verified material survives.' in fragments[0]['content']
    assert fragments[0]['source_fields']


def test_shared_markdown_retains_successful_fragment_when_peer_returns_empty():
    async def send(msg):
        body = json.loads(msg[1]['content'])
        if 'sections' not in body:
            raise AssertionError('merge must not run after invalid source batch')
        return '' if 'empty-me' in str(body['sections']) else '## Shared invariants\\nValid fragment.'

    run = ModelRun('p', 'shared', send)
    context = {'a': 'verified source ' * 1000, 'b': 'empty-me ' * 1300}
    with pytest.raises(SharedBriefMergeBlocked) as blocked:
        asyncio.run(markdown(run, 'shared_brief', 'write', context, require_merge=True))
    fragments = blocked.value.fragments
    assert len(fragments) == 1
    assert isinstance(blocked.value.__cause__, HTTPException)
    assert blocked.value.__cause__.status_code == 502
    assert blocked.value.__cause__.detail == '本批没有收到有效模型正文。'
    assert 'Valid fragment.' in fragments[0]['content']
    assert fragments[0]['source_fields']


def test_shared_markdown_refuses_oversized_merge_instead_of_concatenating():
    async def send(msg):
        assert size(msg) <= DOCUMENT_LIMIT
        return "候选章节\\n" * 8000

    run = ModelRun('p', 'shared', send)
    with pytest.raises(SharedBriefMergeBlocked, match='已保留分片材料') as exc:
        asyncio.run(markdown(run, 'shared_brief', 'write', {'existing': '来源章节\\n' * 12000}, require_merge=True))
    assert exc.value.status_code == 422
    assert exc.value.fragments and all(fragment['content'] for fragment in exc.value.fragments)
    assert run.count > 1


def test_discovery_batches_run_concurrently_with_configured_limit(tmp_path):
    for number in range(20):
        (tmp_path / f'page-{number}.html').write_text(f'<title>页面 {number}</title><main>内容</main>')

    active = peak = 0
    started = 0

    async def send(msg):
        nonlocal active, peak, started
        active += 1
        started += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        body = json.loads(msg[1]['content'])
        active -= 1
        return json.dumps({'pages': [
            {'path': f"/{row['source']}", 'title': row['source'], 'sources': [row['source']]}
            for row in body['structure']
        ]})

    pages, repaired = asyncio.run(analysis.discover(
        ModelRun('p', 'test', send), Index.scan(tmp_path), {'language': '中文'}, concurrency=3))

    assert started > 3
    assert 1 < peak <= 3
    assert repaired == 0
    assert pages


def test_discovery_timeout_isolated_from_other_batches(tmp_path, monkeypatch):
    for number in range(10):
        (tmp_path / f'page-{number}.html').write_text(f'<title>页面 {number}</title><main>内容</main>')
    monkeypatch.setattr(analysis, 'DISCOVERY_BATCH_TIMEOUT_SECONDS', 0.01)
    events = []
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        body = json.loads(msg[1]['content'])
        if calls == 1:
            await asyncio.sleep(0.05)
        return json.dumps({'pages': [
            {'path': f"/{row['source']}", 'title': row['source'], 'sources': [row['source']]}
            for row in body['structure']
        ]})

    run = ModelRun('p', 'test', send)
    run.log = lambda **fields: events.append(fields)
    pages, repaired = asyncio.run(analysis.discover(run, Index.scan(tmp_path), {'language': '中文'}))

    assert calls > 1
    assert repaired == 0
    assert pages
    assert any(event.get('error') == 'discovery batch timeout' for event in events)
    assert any(event.get('batch_completed') for event in events)


def test_real_entry_batches_chunks_even_with_source_deadline(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    root.mkdir()
    (root / 'index.html').write_text('0123456789abcdef')
    index = Index.scan(root)
    page = {'stable_key': 'batched-with-deadline', 'path': '/', 'route': '/', 'panelId': '',
            'title': 'Home', 'sources': ['index.html']}
    chunks = [
        {'ref': f'0:{i*4}:{(i+1)*4}', 'path': 'index.html', 'range': [i*4, (i+1)*4],
         'lines': [1, 1], 'content': 'abcd'}
        for i in range(4)
    ]
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))
    batch_sizes = []

    async def send(msg):
        body = json.loads(msg[1]['content'])
        batch_sizes.append(len(body['chunks']))
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'verified'} for c in body['chunks']
        ]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'deadline-batch')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='model-a')
        deadline = asyncio.get_running_loop().time() + 60
        result = await analysis.analyze_page(
            ModelRun('p', 'inv', send), index, root, page, [page], {'language': '中文'},
            attempt, cache, asyncio.Semaphore(4), deadline=deadline,
        )
        assert result['confidence'] == 'source-verified'
        assert batch_sizes == [4]
        assert cache.stats['requests'] == 1
        assert cache.stats['total'] == 4
        assert cache.stats['completed'] == 4

    asyncio.run(exercise())


def test_repo_eight_entry_cold_inventory_under_40_calls_with_deadline(tmp_path):
    root = Path(__file__).parents[1]
    index = Index.scan(root)
    raw_entries = index.entries()
    pages = [
        {**e,
         'path': e['route'] + ('#' + e['panelId'] if e['panelId'] and not e['route'].endswith('#' + e['panelId']) else ''),
         'stable_key': analysis.digest((e['route'], e['panelId']))[:24]}
        for e in raw_entries[:8]
    ]
    task = {'language': '中文'}
    batch_sizes = []

    async def send(msg):
        assert size(msg) <= SOURCE_LIMIT
        body = json.loads(msg[1]['content'])
        assert size([{'role': 'system', 'content': ''}, {'role': 'user', 'content': json.dumps(body['chunks'], ensure_ascii=False, separators=(',', ':'))}]) <= BODY_LIMIT
        batch_sizes.append(len(body['chunks']))
        await asyncio.sleep(0)
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'verified'} for c in body['chunks']
        ]})

    async def exercise():
        run = ModelRun('p', 'inventory_full', send)
        attempt = analysis.Attempt(tmp_path / 'cache', 'repo-8-bench')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='repo-8-bench')
        limiter = asyncio.Semaphore(8)
        deadline = asyncio.get_running_loop().time() + 600
        sem = asyncio.Semaphore(4)

        async def analyze_one(page):
            async with sem:
                return await analysis.analyze_page(
                    run, index, root, page, pages, task, attempt, cache, limiter, deadline=deadline,
                )

        results = await asyncio.gather(*(analyze_one(p) for p in pages))
        await cache.aclose()
        assert len(results) == 8
        assert all(r['confidence'] == 'source-verified' and r['source_coverage']['complete'] for r in results)
        assert len(batch_sizes) <= 40
        assert any(count > 1 for count in batch_sizes)
        assert cache.stats['requests'] == len(batch_sizes)
        assert cache.stats['total'] == cache.stats['completed']
        assert cache.stats['failed'] == 0
        assert cache.stats['cache_hits'] + cache.stats['shared_waits'] > 0

    asyncio.run(exercise())


def test_real_entry_batch_failure_fallback_preserves_159_count_and_isolates_cache(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    root.mkdir()
    total_blocks = 159
    content = ''.join(f'{i:04d}' for i in range(total_blocks))
    (root / 'index.html').write_text(content)
    index = Index.scan(root)
    page = {'stable_key': 'fallback-159', 'path': '/', 'route': '/', 'panelId': '',
            'title': 'Home', 'sources': ['index.html']}
    # 每个块约 850 字节，每批约装 8 个块；159 个块分为多个多块批次。
    chunks = [
        {'ref': f'0:{i*4}:{(i+1)*4}', 'path': 'index.html', 'range': [i*4, (i+1)*4],
         'lines': [1, 1], 'content': f'{i:04d}' + 'x' * 800}
        for i in range(total_blocks)
    ]
    bad_ref = chunks[5]['ref']
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))
    batch_rejected = False
    calls = []

    async def send(msg):
        nonlocal batch_rejected
        body = json.loads(msg[1]['content'])
        refs = [c['ref'] for c in body['chunks']]
        calls.append(refs)
        if bad_ref in refs and len(refs) > 1:
            batch_rejected = True
            raise HTTPException(502, 'batch validation rejected')
        if refs == [bad_ref]:
            raise HTTPException(502, 'persistent chunk failure')
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'verified', 'features': [c['ref']]} for c in body['chunks']
        ]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'fallback-159')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='fallback-159')
        task = {'language': '中文'}
        deadline = asyncio.get_running_loop().time() + 60
        result = await analysis.analyze_page(
            ModelRun('p', 'inv', send), index, root, page, [page], task,
            attempt, cache, asyncio.Semaphore(8), deadline=deadline,
        )
        assert batch_rejected
        assert result['analysis_status'] == 'incomplete'
        assert len(result['evidence_refs']) == 158
        assert cache.stats['total'] == 159
        assert cache.stats['completed'] == 159
        assert cache.stats['failed'] == 1
        assert cache._load(cache._key(chunks[5], task)) is None
        assert sum(1 for c in chunks if cache._load(cache._key(c, task)) is not None) == 158

        # 下一候选复用已缓存的 158 个成功块，仅对 1 个失败块发起新请求。
        calls_before = len(calls)
        second_page = page | {'stable_key': 'fallback-159-b', 'path': '/#b'}
        second = await analysis.analyze_page(
            ModelRun('p', 'inv', send), index, root, second_page, [page, second_page], task,
            attempt, cache, asyncio.Semaphore(8), deadline=deadline,
        )
        assert second['analysis_status'] == 'incomplete'
        assert len(second['evidence_refs']) == 158
        assert calls[calls_before:] == [[bad_ref]]

    asyncio.run(exercise())


def test_real_entry_shared_batch_timeout_and_cancel_do_not_kill_sibling_candidate(tmp_path, monkeypatch):
    root = tmp_path / 'repo'
    root.mkdir()
    (root / 'index.html').write_text('abcdefgh')
    index = Index.scan(root)
    page_a = {'stable_key': 'cand-a', 'path': '/#a', 'route': '/#a', 'panelId': '', 'title': 'A', 'sources': ['index.html']}
    page_b = {'stable_key': 'cand-b', 'path': '/#b', 'route': '/#b', 'panelId': '', 'title': 'B', 'sources': ['index.html']}
    chunks = [
        {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'},
        {'ref': '0:4:8', 'path': 'index.html', 'range': [4, 8], 'lines': [1, 1], 'content': 'efgh'},
    ]
    monkeypatch.setattr(analysis, 'chunks_for', lambda *_: iter(chunks))
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def send(msg):
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        body = json.loads(msg[1]['content'])
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'shared-ok', 'features': [c['ref']]} for c in body['chunks']
        ]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'shared-batch')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='shared-batch')
        run = ModelRun('p', 'inv', send)
        limiter = asyncio.Semaphore(4)
        task = {'language': '中文'}
        now = asyncio.get_running_loop().time()

        task_a = asyncio.create_task(analysis.analyze_page(
            run, index, root, page_a, [page_a, page_b], task, attempt, cache, limiter, deadline=now + 0.04,
        ))
        await started.wait()
        task_b = asyncio.create_task(analysis.analyze_page(
            run, index, root, page_b, [page_a, page_b], task, attempt, cache, limiter, deadline=now + 5.0,
        ))
        with pytest.raises(HTTPException) as caught:
            await task_a
        assert caught.value.status_code == 504
        # 候选 A 超时不能取消正在运行的共享批任务；释放后候选 B 正常拿到全部事实且总请求仍为 1。
        release.set()
        res_b = await task_b
        assert res_b['confidence'] == 'source-verified'
        assert calls == 1
        await cache.aclose()
        assert not cache.inflight and not cache.batch_jobs

    asyncio.run(exercise())


def test_source_cache_key_isolated_by_strategy_version(tmp_path):
    chunk = {'ref': '0:0:4', 'path': 'index.html', 'range': [0, 4], 'lines': [1, 1], 'content': 'abcd'}
    task = {'language': '中文'}
    inv_cache = analysis.SourceCache(tmp_path, identity='same', strategy='inventory-v1')
    other_cache = analysis.SourceCache(tmp_path, identity='same', strategy='legacy-v0')
    assert inv_cache._key(chunk, task) != other_cache._key(chunk, task)


def test_inventory_strategy_generalizes_across_renamed_paths_and_preserves_dynamic_js_page(tmp_path):
    # 1) 更换项目名、目录名与资源文件名后，盘点策略依然按通用结构收敛样式与跨模块脚本。
    def build_project(base, html_dir, css_name, hub_name, mod_a, mod_b):
        (base / html_dir).mkdir(parents=True, exist_ok=True)
        (base / html_dir / 'index.html').write_text(
            f'''<link rel="stylesheet" href="{css_name}"><script type="module" src="boot.js"></script>
<nav><a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a>
<a href="#billing" aria-controls="billingBox" data-inventory-route="账单">账单</a></nav>
<main>
<section id="ordersBox"><h1>订单中心</h1><p>查看与筛选订单列表</p><button id="loadOrders" onclick="openOrders()">加载</button></section>
<section id="billingBox"><h1>账单中心</h1><p>导出发票与核对账单</p><button id="loadBills" onclick="openBills()">导出</button></section>
</main>'''
        )
        (base / html_dir / 'boot.js').write_text(f'import "./{hub_name}";\n')
        (base / html_dir / hub_name).write_text(
            f'import {{ openOrders }} from "./{mod_a}";\nimport {{ openBills }} from "./{mod_b}";\n'
            'export function routeInit() { document.getElementById("loadOrders"); document.getElementById("loadBills"); }\n'
            + '\n'.join(f'function helper{i}() {{ return "{i}" + "' + 'z' * 400 + '"; }}' for i in range(40))
        )
        (base / html_dir / mod_a).write_text(
            'export function openOrders() { document.getElementById("loadOrders"); return "orders"; }\n'
            + '\n'.join(f'function orderDetail{i}() {{ return "' + 'o' * 600 + '"; }}' for i in range(25))
        )
        (base / html_dir / mod_b).write_text(
            'export function openBills() { document.getElementById("loadBills"); return "bills"; }\n'
            + '\n'.join(f'function billDetail{i}() {{ return "' + 'b' * 600 + '"; }}' for i in range(25))
        )
        (base / html_dir / css_name).write_text(
            ':root { --brand: #123456; --surface: #fafafa; }\n'
            + '\n'.join(f'.orders-card-{i}, #loadOrders {{ padding: {i}px; color: var(--brand); }}' for i in range(800))
        )
        idx = Index.scan(base)
        pages = analysis.reconcile(idx, [], idx.entries())
        return idx, pages

    idx1, pages1 = build_project(tmp_path / 'proj_one', 'web', 'theme.css', 'hub.js', 'orders.js', 'billing.js')
    idx2, pages2 = build_project(tmp_path / 'acme_portal', 'portal', 'palette.css', 'shell.js', 'sales.js', 'invoices.js')

    r1, g1 = idx1.inventory_selection(pages1[0], pages1)
    r2, g2 = idx2.inventory_selection(pages2[0], pages2)
    assert not g1 and not g2
    # 盘点模式下不应把另一个业务模块（billing.js / invoices.js）扩散进来，且样式被收敛到摘要区间。
    assert 'web/billing.js' not in r1 and 'portal/invoices.js' not in r2
    assert 'web/orders.js' in r1 and 'portal/sales.js' in r2
    css_bytes_1 = sum(b - a for a, b in r1.ranges['web/theme.css'])
    css_bytes_2 = sum(b - a for a, b in r2.ranges['portal/palette.css'])
    assert css_bytes_1 == css_bytes_2 <= 2048
    # 同时验证文档精读 index.selection() 仍保留完整路由样式证据，未受盘点策略影响。
    doc_r1, _ = idx1.selection(pages1[0], pages1)
    doc_css_bytes = sum(b - a for a, b in doc_r1.ranges['web/theme.css'])
    assert doc_css_bytes > css_bytes_1 * 5

    # 2) 纯 JS 动态渲染页面（空壳 HTML + 脚本末尾注册动态路由）不得被盘点压缩漏掉必要入口。
    spa = tmp_path / 'pure_js_spa'
    spa.mkdir()
    (spa / 'index.html').write_text('<div id="app"></div><script src="runtime.js"></script>')
    (spa / 'runtime.js').write_text('// padding\n' * 1200 + 'function mountDynamicCheckout() { return "/checkout"; }\n')
    spa_idx = Index.scan(spa)
    spa_pages = analysis.reconcile(spa_idx, [], spa_idx.entries())
    spa_reasons, spa_gaps = spa_idx.inventory_selection(spa_pages[0], spa_pages)
    assert not spa_gaps and 'runtime.js' in spa_reasons
    spa_chunks = list(analysis.chunks_for(spa_idx, spa, spa_reasons, lambda c: True))
    assert any('mountDynamicCheckout' in c['content'] for c in spa_chunks)


def test_routed_dynamic_shell_reads_called_render_functions_and_keeps_sibling_static_isolated(tmp_path):
    # 反例回归：带路由的空壳容器由 mount() 二次调用 renderOrders() -> renderOrderSummary() 生成正文，
    # 盘点策略必须识别其为空壳容器、跨文件追踪并完整保留被调用渲染函数，同时不向静态兄弟页扩散。
    repo = tmp_path / 'routed_shell'
    repo.mkdir()
    (repo / 'index.html').write_text(
        '''<link rel="stylesheet" href="theme.css">
<script type="module" src="app.js"></script>
<nav>
  <a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a>
  <a href="#billing" aria-controls="billingBox" data-inventory-route="账单">账单</a>
</nav>
<main>
  <section id="ordersBox"></section>
  <section id="billingBox">
    <h1>账单中心</h1>
    <p>查看与导出历史账单、核对发票信息与付款记录</p>
    <button id="loadBills" onclick="openBills()">导出</button>
  </section>
</main>'''
    )
    (repo / 'theme.css').write_text(
        ':root { --brand: #123456; }\n'
        + '\n'.join(f'.row-{i} {{ padding: {i}px; }}' for i in range(400))
    )
    (repo / 'app.js').write_text(
        'import { renderOrders } from "./orders_view.js";\n'
        'import { openBills } from "./billing.js";\n'
        'export function mount() {\n'
        '  const el = document.getElementById("ordersBox");\n'
        '  renderOrders(el);\n'
        '}\n'
        'export function bindBilling() {\n'
        '  document.getElementById("loadBills").addEventListener("click", openBills);\n'
        '}\n'
        + '\n'.join(f'function padApp{i}() {{ return "' + 'a' * 200 + '"; }}' for i in range(20))
    )
    # 让 renderOrders() 本体超过 2048B，验证空壳动态渲染正文不会被静态主体窗口截断。
    long_markup = '\n'.join(f'  rows.push("<li>订单项-{i}：金额与物流明细</li>");' for i in range(60))
    (repo / 'orders_view.js').write_text(
        'export function renderOrders(el) {\n'
        '  const rows = [];\n'
        f'{long_markup}\n'
        '  el.innerHTML = "<h1>订单详情</h1>" + rows.join("") + renderOrderSummary();\n'
        '}\n'
        'function renderOrderSummary() {\n'
        '  return "<footer class=\\"order-summary\\">订单汇总确认标记</footer>";\n'
        '}\n'
        + '\n'.join(f'function unusedOrderHelper{i}() {{ return "' + 'u' * 200 + '"; }}' for i in range(20))
    )
    (repo / 'billing.js').write_text(
        'export function openBills() { document.getElementById("loadBills"); return "bills"; }\n'
        'function billingOnlySecret() { return "billing-only"; }\n'
    )

    idx = Index.scan(repo)
    pages = analysis.reconcile(idx, [], idx.entries())
    orders_page = next(p for p in pages if p['route'] == '/#orders')
    billing_page = next(p for p in pages if p['route'] == '/#billing')

    # 1) 带路由空壳页：保留 mount() + 完整 renderOrders() + renderOrderSummary()，裁剪 billing.js，CSS 仍收敛。
    orders_reasons, orders_gaps = idx.inventory_selection(orders_page, pages)
    assert not orders_gaps
    assert not orders_reasons.uncertain
    assert 'app.js' in orders_reasons and 'orders_view.js' in orders_reasons
    assert 'billing.js' not in orders_reasons
    assert sum(b - a for a, b in orders_reasons.ranges['theme.css']) <= 2048

    orders_chunks = list(analysis.chunks_for(idx, repo, orders_reasons, lambda c: True))
    orders_text = '\n'.join(c['content'] for c in orders_chunks)
    assert 'function mount()' in orders_text
    assert 'function renderOrders(el)' in orders_text
    assert '订单项-59：金额与物流明细' in orders_text
    assert '订单汇总确认标记' in orders_text
    assert 'billingOnlySecret' not in orders_text and 'unusedOrderHelper0' not in orders_text

    # 2) 文档选择策略 index.selection() 保持一致，不受影响。
    doc_reasons, doc_gaps = idx.selection(orders_page, pages)
    assert not doc_gaps and 'orders_view.js' in doc_reasons

    # 3) 富静态兄弟页 #billing 仍走静态快速路径，不扩散进 orders_view.js。
    billing_reasons, billing_gaps = idx.inventory_selection(billing_page, pages)
    assert not billing_gaps and 'orders_view.js' not in billing_reasons and 'billing.js' in billing_reasons

    # 4) 走真实 analyze_page 入口核对覆盖判定：完整读到动态渲染函数后返回 complete=True。
    async def send(msg):
        body = json.loads(msg[1]['content'])
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'verified'} for c in body['chunks']
        ]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'routed-shell-ok')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='routed-shell-ok')
        result = await analysis.analyze_page(
            ModelRun('p', 'inv', send), idx, repo, orders_page, pages, {'language': '中文'},
            attempt, cache, asyncio.Semaphore(4), deadline=asyncio.get_running_loop().time() + 60,
        )
        await cache.aclose()
        assert result['confidence'] == 'source-verified'
        assert result['source_coverage']['complete'] is True
        assert not result['source_coverage'].get('pending_confirmation')
        assert any(ref['path'] == 'orders_view.js' for ref in result['evidence_refs'])

    asyncio.run(exercise())


def test_routed_dynamic_shell_unconfirmed_body_marks_pending_confirmation_and_not_complete(tmp_path):
    async def run_page(repo, route_key):
        idx = Index.scan(repo)
        pages = analysis.reconcile(idx, [], idx.entries())
        page = next(p for p in pages if p['route'] == route_key)

        async def send(msg):
            body = json.loads(msg[1]['content'])
            return json.dumps({'observations': [
                {'ref': c['ref'], 'purpose': 'verified'} for c in body['chunks']
            ]})

        attempt = analysis.Attempt(tmp_path / f'cache-{repo.name}', repo.name)
        cache = analysis.SourceCache(tmp_path / f'cache-{repo.name}', identity=repo.name)
        res = await analysis.analyze_page(
            ModelRun('p', 'inv', send), idx, repo, page, pages, {'language': '中文'},
            attempt, cache, asyncio.Semaphore(4), deadline=asyncio.get_running_loop().time() + 60,
        )
        await cache.aclose()
        return idx, pages, page, res

    # 场景 A：空壳容器 + 动态路由脚本未静态命中容器选择器 -> 必须输出待确认标记且 complete=False。
    repo_a = tmp_path / 'shell_unmatched_router'
    repo_a.mkdir()
    (repo_a / 'index.html').write_text(
        '<script src="router.js"></script>'
        '<nav><a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a></nav>'
        '<main><section id="ordersBox"></section></main>'
    )
    (repo_a / 'router.js').write_text(
        'function dispatch() {\n'
        '  const key = location.hash.slice(1);\n'
        '  document.querySelector("[data-view=" + key + "]").innerHTML = "<h1>订单</h1>";\n'
        '}\n'
        + '\n'.join(f'function extra{i}() {{ return "' + 'x' * 250 + '"; }}' for i in range(25))
    )
    _idx_a, _pages_a, _page_a, res_a = asyncio.run(run_page(repo_a, '/#orders'))
    assert res_a['source_coverage']['complete'] is False
    assert res_a['source_coverage'].get('pending_confirmation')
    assert res_a.get('uncertainties')

    # 场景 B：空壳容器无任何脚本 -> 必须输出待确认标记且 complete=False。
    repo_b = tmp_path / 'shell_no_script'
    repo_b.mkdir()
    (repo_b / 'index.html').write_text(
        '<nav><a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a></nav>'
        '<main><section id="ordersBox"></section></main>'
    )
    _idx_b, _pages_b, _page_b, res_b = asyncio.run(run_page(repo_b, '/#orders'))
    assert res_b['source_coverage']['complete'] is False
    assert res_b['source_coverage'].get('pending_confirmation')

    # 场景 C：被调用渲染函数为未分块的 export default function，超大文件（>8KB）无法精确定位 -> 必须 pending_confirmation 且 complete=False；
    # 小文件（<=8KB）则整文件保留并完整覆盖。
    repo_c = tmp_path / 'shell_unparsed_large'
    repo_c.mkdir()
    (repo_c / 'index.html').write_text(
        '<script type="module" src="app.js"></script>'
        '<nav><a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a></nav>'
        '<main><section id="ordersBox"></section></main>'
    )
    (repo_c / 'app.js').write_text(
        'import renderOrders from "./orders_default.js";\n'
        'export function mount() { renderOrders(document.getElementById("ordersBox")); }\n'
    )
    (repo_c / 'orders_default.js').write_text(
        '\n'.join(f'function noise{i}() {{ return "' + 'n' * 300 + '"; }}' for i in range(35))
        + '\nexport default function renderOrders(el) { el.innerHTML = "<h1>订单详情</h1>"; }\n'
    )
    _idx_c, _pages_c, _page_c, res_c = asyncio.run(run_page(repo_c, '/#orders'))
    assert res_c['source_coverage']['complete'] is False
    assert any('orders_default.js' in msg for msg in res_c['source_coverage'].get('pending_confirmation', []))

    repo_d = tmp_path / 'shell_unparsed_small'
    repo_d.mkdir()
    (repo_d / 'index.html').write_text(
        '<script type="module" src="app.js"></script>'
        '<nav><a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a></nav>'
        '<main><section id="ordersBox"></section></main>'
    )
    (repo_d / 'app.js').write_text(
        'import renderOrders from "./orders_default.js";\n'
        'export function mount() { renderOrders(document.getElementById("ordersBox")); }\n'
    )
    (repo_d / 'orders_default.js').write_text(
        'function helper() { return 1; }\n'
        'export default function renderOrders(el) { el.innerHTML = "<h1>小文件订单详情</h1>"; }\n'
    )
    idx_d, pages_d, page_d, res_d = asyncio.run(run_page(repo_d, '/#orders'))
    reasons_d, _ = idx_d.inventory_selection(page_d, pages_d)
    chunks_d = list(analysis.chunks_for(idx_d, repo_d, reasons_d, lambda c: True))
    assert any('小文件订单详情' in c['content'] for c in chunks_d)
    assert res_d['source_coverage']['complete'] is True


def test_routed_dynamic_shell_with_inline_script_merges_ranges_without_type_error(tmp_path):
    # 回归：带路由动态空壳及富静态兄弟页包含 HTML 内联 <script> 时，
    # union() 混收 list 与 tuple 区间不得抛出 TypeError，且完整保留命中渲染链并保持兄弟页隔离。
    repo = tmp_path / 'routed_inline_shell'
    repo.mkdir()
    (repo / 'index.html').write_text(
        '''<nav>
  <a href="#orders" aria-controls="ordersBox" data-inventory-route="订单">订单</a>
  <a href="#billing" aria-controls="billingBox" data-inventory-route="账单">账单</a>
</nav>
<main>
  <section id="ordersBox"></section>
  <section id="billingBox">
    <h1>账单中心</h1>
    <p>查看与导出历史账单、核对发票信息与付款记录</p>
    <button id="loadBills" onclick="openBills()">导出</button>
  </section>
</main>
<script>
function mountOrders() {
  const el = document.getElementById("ordersBox");
  renderInlineOrders(el);
}
function renderInlineOrders(el) {
  el.innerHTML = "<h1>内联订单详情</h1><p>动态渲染正文标记</p>";
}
function openBills() {
  document.getElementById("loadBills");
  return "inline-billing-action";
}
function unusedInlineHelper() {
  return "unused-inline-marker";
}
</script>'''
    )

    idx = Index.scan(repo)
    pages = analysis.reconcile(idx, [], idx.entries())
    orders_page = next(p for p in pages if p['route'] == '/#orders')
    billing_page = next(p for p in pages if p['route'] == '/#billing')

    # 1) 带路由动态空壳 + 内联 <script>（覆盖 restrict_inventory shell 分支 union 调用）
    orders_reasons, orders_gaps = idx.inventory_selection(orders_page, pages)
    assert not orders_gaps
    assert not orders_reasons.uncertain
    orders_text = '\n'.join(c['content'] for c in analysis.chunks_for(idx, repo, orders_reasons, lambda c: True))
    assert 'function mountOrders()' in orders_text
    assert '动态渲染正文标记' in orders_text
    assert 'inline-billing-action' not in orders_text
    assert 'unused-inline-marker' not in orders_text

    # 2) 富静态兄弟页 + 内联 <script>（覆盖 restrict_inventory 静态分支 union 调用）
    billing_reasons, billing_gaps = idx.inventory_selection(billing_page, pages)
    assert not billing_gaps
    billing_text = '\n'.join(c['content'] for c in analysis.chunks_for(idx, repo, billing_reasons, lambda c: True))
    assert 'inline-billing-action' in billing_text
    assert '动态渲染正文标记' not in billing_text
    assert 'unused-inline-marker' not in billing_text

    # 3) 文档精读模式 index.selection()（覆盖 restrict() union 调用）
    doc_reasons, doc_gaps = idx.selection(orders_page, pages)
    assert not doc_gaps
    doc_text = '\n'.join(c['content'] for c in analysis.chunks_for(idx, repo, doc_reasons, lambda c: True))
    assert '动态渲染正文标记' in doc_text

    # 4) 走真实 analyze_page 入口确认完整覆盖
    async def send(msg):
        body = json.loads(msg[1]['content'])
        return json.dumps({'observations': [
            {'ref': c['ref'], 'purpose': 'verified'} for c in body['chunks']
        ]})

    async def exercise():
        attempt = analysis.Attempt(tmp_path / 'cache', 'inline-shell-ok')
        cache = analysis.SourceCache(tmp_path / 'cache', identity='inline-shell-ok')
        result = await analysis.analyze_page(
            ModelRun('p', 'inv', send), idx, repo, orders_page, pages, {'language': '中文'},
            attempt, cache, asyncio.Semaphore(4), deadline=asyncio.get_running_loop().time() + 60,
        )
        await cache.aclose()
        assert result['confidence'] == 'source-verified'
        assert result['source_coverage']['complete'] is True
        assert not result['source_coverage'].get('pending_confirmation')

    asyncio.run(exercise())
