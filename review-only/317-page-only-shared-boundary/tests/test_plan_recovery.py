import asyncio
import json
from io import BytesIO
from unittest.mock import AsyncMock

import pytest
from PIL import Image
from frontloom import app as module


@pytest.fixture(autouse=True)
def isolate_dag_review(monkeypatch):
    # Synthetic DAG routes are not renderable; exercise the real gate in test_visibility_flow.
    async def inspect(pid, key, root, project, designs, images, *args):
        return dict(status='passed', pages=[dict(page_id=i,status='passed',issues=[]) for i in images])
    monkeypatch.setattr(module.visual_gate, 'inspect_batch', inspect)


def test_plan_endpoint_passes_page_subset_and_shared_file_policy(monkeypatch, tmp_path):
    monkeypatch.setattr(module, 'workspace_data', lambda: tmp_path)
    monkeypatch.setattr(module, 'implementation_project', lambda *a, **kw: None)
    captured = {}

    async def generate(project_id, text_channel, **options):
        captured.update(project_id=project_id, channel=text_channel, options=options)
        return {"status": "ready"}

    request = object()
    monkeypatch.setattr(module, "channel", lambda _request, capability: (capability,))
    monkeypatch.setattr(module, "generate_implementation_plan", generate)
    result = asyncio.run(module.plan_implementation(
        "project", request,
        module.ImplementationPlanInput(page_ids=["two"], shared_file_policy="page_only"),
    ))
    assert result == {"status": "ready"}
    assert captured == {
        "project_id": "project", "channel": ("text",),
        "options": {"page_ids": ["two"], "shared_file_policy": "page_only", "auto_repair": True},
    }


def test_target_preview_is_read_only_and_distinguishes_generation_from_write(tmp_path, monkeypatch):
    pages = [dict(id=name, title=name, path='/' + name, selected=True,
                  document='brief', evidence=[name + '.html：页面源码'])
             for name in ('one', 'two', 'missing', 'pending', 'stale')]
    pages[-1]['document_stale'] = True
    project = dict(path=str(tmp_path), writable=False, pages=pages, artifacts=[
        dict(page_id=p['id'], approved=p['id'] != 'pending') for p in pages])
    for name in ['one.html', 'two.html', 'common.css']:
        (tmp_path / name).write_text('body {}')
    record = tmp_path / 'project.json'
    record.write_text(json.dumps(project))
    snapshot = lambda: {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in tmp_path.iterdir()}
    before = snapshot()
    monkeypatch.setattr(module, 'project_record', lambda _: json.loads(record.read_text()))
    monkeypatch.setattr(module, 'require_source', lambda _: None)
    monkeypatch.setattr(module, 'permitted_path', lambda _: tmp_path)
    monkeypatch.setattr(module, 'review_is_current', lambda *_: True)
    monkeypatch.setattr(module, 'store', lambda *_: pytest.fail('GET must not persist'))
    result = module.implementation_eligibility('project')
    assert snapshot() == before
    assert result['file_owners'] == {'common.css': [], 'one.html': ['one'], 'two.html': ['two']}
    assert [row['page_id'] for row in result['pages'] if row['can_generate']] == ['one', 'two']
    assert all('read_only' in row['reasons'] for row in result['pages'])
    assert 'no_source_files' in result['pages'][2]['reasons']
    assert 'design_not_approved' in result['pages'][3]['reasons']
    assert 'brief_missing_or_stale' in result['pages'][4]['reasons']
    monkeypatch.setattr(module, 'permitted_path', lambda _: tmp_path / 'gone')
    unavailable = module.implementation_eligibility('project')
    assert all(not p['can_generate'] and 'source_unreadable' in p['reasons'] for p in unavailable['pages'])
    assert snapshot() == before


def test_implementation_project_accepts_an_approved_page_subset(tmp_path, monkeypatch):
    project = {
        "path": str(tmp_path), "pages": [
            {"id": "one", "title": "One", "selected": True},
            {"id": "two", "title": "Two", "selected": True},
        ],
        "artifacts": [
            {"id": "design-one", "page_id": "one"},
            {"id": "design-two", "page_id": "two"},
        ],
    }
    monkeypatch.setattr(module, "project_record", lambda _: project)
    monkeypatch.setattr(module, "require_source", lambda _: None)
    monkeypatch.setattr(module, "permitted_path", lambda _: tmp_path)
    monkeypatch.setattr(module, "review_is_current", lambda _project, artifact: True)
    selected, _root, designs = module.implementation_project("p", require_write=False, page_ids=["two"])
    assert selected is project
    assert [item["page_id"] for item in designs] == ["two"]
    with pytest.raises(module.HTTPException) as exc:
        module.implementation_project("p", require_write=False, page_ids=["missing"])
    assert exc.value.status_code == 422


def test_independent_plan_pages_generate_concurrently_then_merge_in_page_order(tmp_path, monkeypatch):
    async def exercise():
        source_root = tmp_path / 'site'
        source_root.mkdir()
        texts = {'one.html': '<main>ONE</main>', 'two.html': '<main>TWO</main>'}
        for name, text in texts.items():
            (source_root / name).write_text(text)
        monkeypatch.setattr(module.settings, 'data_dir', tmp_path / 'data')
        project_id = 'parallel-plan-test'
        data = tmp_path / 'data' / 'projects' / project_id
        data.mkdir(parents=True)
        pages = [
            {'id': 'one', 'title': '第一页', 'path': '/one', 'selected': True,
             'document': '第一份简报', 'evidence': ['one.html：页面源码']},
            {'id': 'two', 'title': '第二页', 'path': '/two', 'selected': True,
             'document': '第二份简报', 'evidence': ['two.html：页面源码']},
        ]
        designs = []
        for page in pages:
            filename = page['id'] + '.png'
            Image.new('RGB', (1, 1)).save(data / filename)
            designs.append({'id': 'design-' + page['id'], 'page_id': page['id'], 'filename': filename})
        project = {'pages': pages, 'analysis': {'design_brief': '共享规则'}}
        monkeypatch.setattr(module, 'implementation_project', lambda *args, **kwargs: (project, source_root, designs))
        monkeypatch.setattr(module, 'inventory', lambda root: (list(texts), []))
        monkeypatch.setattr(module, 'implementation_sources', lambda *args: texts.copy())
        progress = {}
        monkeypatch.setattr(module, 'implementation_progress', progress)
        active = peak = 0
        observed_active = []
        replies = []

        async def respond(messages, channel, *, images=()):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.02)
                state = progress[module.implementation_plan_file(project_id)]
                observed_active.append(state['active'])
                payload = json.loads(messages[1]['content'])
                page_id = payload['target_page']['id']
                name = page_id + '.html'
                replies.append(page_id)
                return json.dumps({
                    'coverage': {'page_id': page_id, 'component': 'main', 'files': [name],
                                 'summary': page_id, 'consistency': '共享规则保持一致。'},
                    'edits': [{'path': name, 'old': texts[name], 'new': texts[name].replace('>', ' data-page="' + page_id + '">', 1)}],
                })
            finally:
                active -= 1

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        result = await module.logged_implementation_plan(
            project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        assert peak == 2
        assert max(observed_active) == 2
        state = progress[module.implementation_plan_file(project_id)]
        assert (state['completed'], state['total'], state['active']) == (2, 2, 0)
        assert set(replies) == {'one', 'two'}
        assert [item['page_id'] for item in result['coverage']] == ['one', 'two']
        assert result['diff'].index('one.html') < result['diff'].index('two.html')
        assert module.implementation_plan_file(project_id).is_file()

    asyncio.run(exercise())


    assert module.plan_parallel_indices([
        {"home.html"}, {"shared.js", "one.css"}, {"shared.js", "two.css"}, {"about.html"},
    ]) == [0, 3]


def test_page_only_missing_shared_dependency_blocks_before_model_request(tmp_path, monkeypatch):
    async def exercise():
        root = tmp_path / "site"
        root.mkdir()
        html = "<main id='one'>One</main>"
        (root / "one.html").write_text(html)
        page = {"id": "one", "title": "One", "path": "/one", "selected": True,
                "document": "Brief", "evidence": ["one.html: page", "missing.css: shared"]}
        project = {"pages": [page], "analysis": {}}
        monkeypatch.setattr(module.settings, "data_dir", tmp_path / "data")
        monkeypatch.setattr(module, "implementation_project", lambda *args, **kwargs: (
            project, root, [{"id": "design-one", "page_id": "one", "filename": "one.png"}]))
        monkeypatch.setattr(module, "inventory", lambda _root: (["one.html"], []))
        monkeypatch.setattr(module, "implementation_sources", lambda *_args: {"one.html": html})
        chat = AsyncMock()
        monkeypatch.setattr(module, "chat_with_channel", chat)
        with pytest.raises(module.HTTPException) as rejected:
            await module.logged_implementation_plan(
                "missing-shared-dependency", ("https://relay.example", "unused", "mock", "responses"), None,
                shared_file_policy="page_only", auto_repair=False,
            )
        assert rejected.value.status_code == 422
        chat.assert_not_awaited()
        assert (root / "one.html").read_text() == html

    asyncio.run(exercise())


@pytest.mark.parametrize("shared_path", ["shared.css", "shared.js"])
def test_page_only_rejects_shared_files_between_selected_pages_without_writing(tmp_path, monkeypatch, shared_path):
    async def exercise():
        root = tmp_path / "site"
        root.mkdir()
        originals = {
            "one.html": "<main id='one'>One</main>",
            "two.html": "<main id='two'>Two</main>",
            "shared.css": ".button { color: red; }",
            "shared.js": "function sharedAction() { return true; }",
        }
        for name, text in originals.items():
            (root / name).write_text(text)
        pages = [
            {"id": page_id, "title": page_id.title(), "path": f"/{page_id}", "selected": True,
             "document": "Page brief", "evidence": [f"{page_id}.html: page", "shared.css: shared", "shared.js: shared"]}
            for page_id in ("one", "two")
        ]
        designs = []
        project_id = "selected-shared-write-boundary"
        data = tmp_path / "data" / "projects" / project_id
        data.mkdir(parents=True)
        for page in pages:
            filename = page["id"] + ".png"
            Image.new("RGB", (1, 1)).save(data / filename)
            designs.append({"id": "design-" + page["id"], "page_id": page["id"], "filename": filename})
        project = {"pages": pages, "analysis": {"design_brief": "Keep shared controls consistent."}}
        monkeypatch.setattr(module.settings, "data_dir", tmp_path / "data")
        monkeypatch.setattr(module, "implementation_project", lambda *args, **kwargs: (project, root, designs))
        monkeypatch.setattr(module, "inventory", lambda _root: (list(originals), []))
        monkeypatch.setattr(module, "implementation_sources", lambda *_args: originals.copy())
        requests = []

        async def respond(messages, _channel, *, images=()):
            payload = json.loads(messages[1]["content"])
            requests.append(payload)
            page_id = payload["target_page"]["id"]
            return json.dumps({"edits": [
                {"path": page_id + ".html", "old": originals[page_id + ".html"],
                 "new": originals[page_id + ".html"].replace("</main>", " updated</main>")},
                {"path": shared_path, "op": "append", "new": "/* unauthorized shared edit */"},
            ]})

        monkeypatch.setattr(module, "chat_with_channel", respond)
        with pytest.raises(module.HTTPException) as rejected:
            await module.logged_implementation_plan(
                project_id, ("https://relay.example", "unused", "mock", "responses"), None,
                shared_file_policy="page_only", auto_repair=False,
            )
        assert rejected.value.status_code == 502
        assert len(requests) == 1
        payload = requests[0]
        page_html = payload["target_page"]["id"] + ".html"
        assert payload["editable_source_files"] == [page_html]
        assert set(payload["read_only_shared_source_files"]) == {"shared.css", "shared.js"}
        assert payload["current_source_after_previous_page_stages"]["shared.css"] == originals["shared.css"]
        assert payload["current_source_after_previous_page_stages"]["shared.js"] == originals["shared.js"]
        assert module.implementation_plan_file(project_id).exists() is False
        assert {name: (root / name).read_text() for name in originals} == originals

    asyncio.run(exercise())


def test_plan_generation_runs_independent_pages_concurrently_and_preserves_order():
    async def exercise():
        semaphore = asyncio.Semaphore(module.PLAN_GENERATION_CONCURRENCY)
        active = peak = 0

        async def work(value):
            nonlocal active, peak
            async with semaphore:
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.01)
                active -= 1
                return value

        results = await module.gather_plan_pages(work(i) for i in range(5))
        assert results == list(range(5))
        assert peak == module.PLAN_GENERATION_CONCURRENCY

    asyncio.run(exercise())


def test_plan_generation_cancels_and_awaits_siblings_on_failure():
    async def exercise():
        sibling_exited = asyncio.Event()
        ready = asyncio.Event()

        async def sibling():
            ready.set()
            try:
                await asyncio.Future()
            finally:
                sibling_exited.set()

        async def failure():
            await ready.wait()
            raise RuntimeError("generation failed")

        with pytest.raises(RuntimeError, match="generation failed"):
            await module.gather_plan_pages([sibling(), failure()])
        assert sibling_exited.is_set()

    asyncio.run(exercise())


@pytest.mark.parametrize('failure', ['timeout', '524', 'expired'])
def test_resume_second_of_seven(tmp_path, monkeypatch, failure):
    async def scenario():
        source = tmp_path / 'site'
        source.mkdir()
        for i in range(7):
            folder = source / str(i)
            folder.mkdir()
            (folder / 'index.html').write_text(f'<main>页面{i}</main>')
        monkeypatch.setattr(module.settings, 'data_dir', tmp_path / 'data')
        monkeypatch.setattr(module.settings, 'allowed_project_roots', str(source))
        pid = module.add_project(module.ProjectInput(path=str(source)))['id']
        pages = [dict(id=str(i), title=f'页面{i}', path=f'/{i}', selected=True, document='文档' if i == 0 else '') for i in range(7)]
        plan = [dict(title=p['title'], page_ids=[p['id']]) for p in pages]
        module.store(pid, dict(pages=pages, analysis=dict(plan_id='plan', image_plan=plan, design_brief='共享说明')))
        payload = module.PlanRunInput(plan_id='plan', retry=True)
        calls, docs = [], []
        started, release = asyncio.Event(), asyncio.Event()
        png = BytesIO()
        Image.new('RGB', (1, 1)).save(png, 'PNG')

        async def image(p, request):
            calls.append((p.page_id, p.reference_artifact_id))
            return module.save_artifact(pid, p.page_id, png.getvalue(), '', 'model', {})

        async def text(messages, request):
            docs.append(module.plan_step_context.get()[1]['page_id'])
            if len(docs) == 1:
                started.set()
                if failure == '524':
                    raise module.HTTPException(504, '模拟 HTTP 524')
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    await release.wait()
                    return '迟到结果'
            return '有效文档'

        monkeypatch.setattr(module, 'generate_design', image)
        monkeypatch.setattr(module, 'chat', text)
        monkeypatch.setattr(module, 'PLAN_TEXT_SECONDS', .1 if failure == 'timeout' else 180)
        initial = await module.start_plan_run(pid, payload, None)
        first_job = module.plan_jobs[module.job_key(pid)]
        assert (await module.start_plan_run(pid, payload, None))['run_id'] == initial['run_id']
        await asyncio.wait_for(started.wait(), 2)
        if failure == 'expired':
            run = module.project_record(pid)['plan_run']
            run['deadline'] = 1
            module.store(pid, {'plan_run': run})
            assert (await module.plan_run_status(pid))['status'] == 'failed'
            assert module.project_record(pid)['plan_run'] == run
            module.reconcile_plan(pid, run)
        await asyncio.wait_for(first_job, 2)
        failed = module.project_record(pid)['plan_run']
        assert (failed['status'], failed['step'], failed['current'], failed['page_id']) == ('failed', 'page_document', 2, '1')
        assert '超时' in failed['failure_reason'] and '524' not in str(failed['errors'])
        assert set(failed['completed']) == {'0'} and len(calls) == 1
        retry = await module.start_plan_run(pid, payload, None)
        assert retry['run_id'] != initial['run_id']
        release.set()
        await module.plan_jobs[module.job_key(pid)]
        saved = module.project_record(pid)
        assert saved['plan_run']['status'] == 'done'
        assert saved['plan_run']['completed']['0'] == failed['completed']['0'] == calls[1][1]
        assert [p for p, _ in calls] == list('0123456') and docs == list('1123456')
        assert saved['pages'][1]['document'] == '有效文档'
        legacy = dict(status='preparing', current=2, errors={'1': 'HTTP 503 FastAPI .legacy-error'}, completed=failed['completed'])
        module.store(pid, {'plan_run': legacy})
        restored = await module.plan_run_status(pid)
        assert '重试' in restored['failure_reason']
        assert not any(term in str(restored) for term in ('HTTP', 'FastAPI', '.legacy-error'))
        assert module.project_record(pid)['plan_run'] == legacy

    asyncio.run(scenario())


def _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=4):
    source_root = tmp_path / 'site'
    source_root.mkdir()
    html_sections = ''.join(f'<section id="page{i}">Page {i}</section>\n' for i in range(page_count))
    css_rules = ':root { --brand: #111; }\n' + ''.join(f'#page{i} {{ color: #{i}{i}{i}; }}\n' for i in range(page_count))
    texts = {
        'index.html': f'<main>\n{html_sections}</main>\n',
        'style.css': css_rules,
        'app.js': 'const shared = true;\n' + ''.join(f'function renderPage{i}() {{ return {i}; }}\n' for i in range(page_count)),
    }
    for name, text in texts.items():
        (source_root / name).write_text(text, encoding='utf-8')
    monkeypatch.setattr(module.settings, 'data_dir', tmp_path / 'data')
    project_id = 'shared-parallel-test'
    data = tmp_path / 'data' / 'projects' / project_id
    data.mkdir(parents=True)
    pages = [
        {
            'id': f'p{i}',
            'title': f'页面 {i}',
            'path': f'/#page{i}',
            'selected': True,
            'document': f'# 页面 {i}',
            'evidence': ['index.html', 'style.css', 'app.js'],
        }
        for i in range(page_count)
    ]
    designs = []
    for page in pages:
        filename = page['id'] + '.png'
        Image.new('RGB', (1, 1)).save(data / filename)
        designs.append({'id': 'design-' + page['id'], 'page_id': page['id'], 'filename': filename})
    project = {'pages': pages, 'analysis': {'design_brief': '共享规则'}}
    monkeypatch.setattr(module, 'implementation_project', lambda *args, **kwargs: (project, source_root, designs))
    monkeypatch.setattr(module, 'inventory', lambda root: (list(texts), []))
    monkeypatch.setattr(module, 'implementation_sources', lambda *args: texts.copy())
    progress = {}
    monkeypatch.setattr(module, 'implementation_progress', progress)
    return project_id, source_root, texts, pages, progress


def test_single_page_plan_generation_uses_one_request_and_keeps_page_order(tmp_path, monkeypatch):
    async def exercise():
        project_id, _, _, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=1)
        calls = []

        async def respond(messages, channel, *, images=()):
            page_id = json.loads(messages[1]['content'])['target_page']['id']
            calls.append(page_id)
            return json.dumps({
                'coverage': {'page_id': page_id, 'component': '#page0', 'files': ['index.html'],
                             'summary': 'Update one page', 'consistency': 'Shared rules preserved.'},
                'edits': [{'path': 'index.html', 'old': '<section id="page0">Page 0</section>',
                           'new': '<section id="page0" class="v2">Page 0</section>'}],
            })

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        result = await module.logged_implementation_plan(
            project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        assert calls == ['p0']
        assert [item['page_id'] for item in result['coverage']] == ['p0']

    asyncio.run(exercise())


def test_shared_file_pages_draft_concurrently_and_merge_without_overwriting(tmp_path, monkeypatch):
    async def exercise():
        project_id, source_root, texts, pages, progress = _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=8)
        active = peak = 0
        request_pages = []

        async def respond(messages, channel, *, images=()):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.02)
                payload = json.loads(messages[1]['content'])
                page_id = payload['target_page']['id']
                request_pages.append(page_id)
                idx = int(page_id[1:])
                return json.dumps({
                    'coverage': {
                        'page_id': page_id, 'component': f'#page{idx}',
                        'files': ['index.html', 'style.css', 'app.js'],
                        'summary': f'Updated page {idx}', 'consistency': 'Shared tokens kept.',
                    },
                    'edits': [
                        {'path': 'index.html', 'old': f'<section id="page{idx}">Page {idx}</section>',
                         'new': f'<section id="page{idx}" class="v2">Page {idx}</section>'},
                        {'path': 'style.css', 'old': f'#page{idx} {{ color: #{idx}{idx}{idx}; }}',
                         'new': f'#page{idx} {{ color: var(--brand); padding: {idx + 8}px; }}'},
                        {'path': 'app.js', 'old': f'function renderPage{idx}() {{ return {idx}; }}',
                         'new': f'function renderPage{idx}() {{ return {idx + 100}; }}'},
                    ],
                })
            finally:
                active -= 1

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        result = await module.logged_implementation_plan(
            project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        assert peak == module.PLAN_GENERATION_CONCURRENCY
        assert sorted(request_pages) == [f'p{i}' for i in range(8)]
        assert len(request_pages) == 8  # one model request per page; no conflict re-drafts
        assert [item['page_id'] for item in result['coverage']] == [f'p{i}' for i in range(8)]
        plan_data = json.loads(module.implementation_plan_file(project_id).read_text(encoding='utf-8'))
        for idx in range(8):
            assert f'<section id="page{idx}" class="v2">Page {idx}</section>' in plan_data['files']['index.html']['after']
            assert f'#page{idx} {{ color: var(--brand); padding: {idx + 8}px; }}' in plan_data['files']['style.css']['after']
            assert f'function renderPage{idx}() {{ return {idx + 100}; }}' in plan_data['files']['app.js']['after']
        # Disk files remain untouched before apply
        assert (source_root / 'style.css').read_text(encoding='utf-8') == texts['style.css']

    asyncio.run(exercise())


@pytest.mark.parametrize('enabled', [True, False])
def test_shared_file_overlap_conflict_triggers_ordered_rebase_and_recovers(tmp_path, monkeypatch, enabled):
    async def exercise():
        project_id, _, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=2)
        calls_by_page = {'p0': 0, 'p1': 0}
        first_response = asyncio.Event()

        async def respond(messages, channel, *, images=()):
            payload = json.loads(messages[1]['content'])
            page_id = payload['target_page']['id']
            calls_by_page[page_id] += 1
            current_css = payload['current_source_after_previous_page_stages']['style.css']
            if page_id == 'p0':
                first_response.set()
                return json.dumps({
                    'coverage': {'page_id': 'p0', 'component': 'root', 'files': ['style.css'],
                                 'summary': 'Update brand token', 'consistency': 'OK'},
                    'edits': [{'path': 'style.css', 'old': ':root { --brand: #111; }', 'new': ':root { --brand: #222; }'}],
                })
            if calls_by_page['p1'] == 1:
                await first_response.wait()
                # First concurrent draft deliberately conflicts with p0's shared :root edit
                return json.dumps({
                    'coverage': {'page_id': 'p1', 'component': 'root', 'files': ['style.css'],
                                 'summary': 'Conflicting brand token edit', 'consistency': 'OK'},
                    'edits': [{'path': 'style.css', 'old': ':root { --brand: #111; }', 'new': ':root { --brand: #333; }'}],
                })
            # Rebase attempt must receive p0's staged change and prior_pages_applied
            assert ':root { --brand: #222; }' in current_css
            assert [p['page_id'] for p in payload['prior_pages_applied']] == ['p0']
            return json.dumps({
                'coverage': {'page_id': 'p1', 'component': '#page1', 'files': ['style.css'],
                             'summary': 'Rebased page 1 style', 'consistency': 'OK'},
                'edits': [{'path': 'style.css', 'old': '#page1 { color: #111; }', 'new': '#page1 { color: var(--brand); }'}],
            })

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        if not enabled:
            with pytest.raises(module.HTTPException):
                await module.logged_implementation_plan(
                    project_id, ('https://relay.example', 'key', 'model', 'responses'), None, auto_repair=False)
            assert calls_by_page == {'p0': 1, 'p1': 1}
            return
        result = await module.logged_implementation_plan(
            project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        assert result['render_check']['correction_requests_used'] == 1
        assert calls_by_page == {'p0': 1, 'p1': 2}
        assert [item['page_id'] for item in result['coverage']] == ['p0', 'p1']
        plan_data = json.loads(module.implementation_plan_file(project_id).read_text(encoding='utf-8'))
        merged_css = plan_data['files']['style.css']['after']
        assert ':root { --brand: #222; }' in merged_css
        assert '#page1 { color: var(--brand); }' in merged_css

    asyncio.run(exercise())


def test_shared_file_invalid_rebase_exhausts_retries_returns_502_without_writing(tmp_path, monkeypatch):
    async def exercise():
        project_id, source_root, texts, pages, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=2)
        for page in pages:
            page['evidence'] = []  # app.js is context only; conflicts must still be caught.
        first_response = asyncio.Event()
        prior_on_p1 = []

        async def respond(messages, channel, *, images=()):
            payload = json.loads(messages[1]['content'])
            page_id = payload['target_page']['id']
            if page_id == 'p0':
                first_response.set()
                return json.dumps({
                    'coverage': {'page_id': 'p0', 'component': 'app', 'files': ['app.js'],
                                 'summary': 'Add helper', 'consistency': 'OK'},
                    'edits': [{'path': 'app.js', 'old': 'const shared = true;', 'new': 'const shared = true;\nconst mergedToken = 1;'}],
                })
            await first_response.wait()
            prior_on_p1.append([p['page_id'] for p in payload['prior_pages_applied']])
            return json.dumps({
                'coverage': {'page_id': 'p1', 'component': 'app', 'files': ['app.js'],
                             'summary': 'Also declare mergedToken', 'consistency': 'OK'},
                'edits': [{'path': 'app.js', 'old': 'function renderPage1() { return 1; }',
                           'new': 'const mergedToken = 2;\nfunction renderPage1() { return mergedToken; }'}],
            })

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        with pytest.raises(module.HTTPException) as exc:
            await module.logged_implementation_plan(
                project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        # Rebase runs against updated staged app.js and catches the duplicate const SyntaxError
        assert exc.value.status_code == 502
        assert prior_on_p1 == [[], *[['p0']] * 2]
        assert 'mergedToken' in str(exc.value.detail)
        assert not module.implementation_plan_file(project_id).exists()
        assert (source_root / 'app.js').read_text(encoding='utf-8') == texts['app.js']

    asyncio.run(exercise())


def _proposal(pid, *edits):
    return json.dumps({
        'coverage': {'page_id': pid, 'component': pid, 'summary': 'Update ' + pid,
                     'files': list(dict.fromkeys(edit['path'] for edit in edits)), 'consistency': 'OK'},
        'edits': edits,
    })


async def _run_dag(monkeypatch, project_id, respond):
    monkeypatch.setattr(module, 'chat_with_channel', respond)
    async with asyncio.timeout(10):
        return await module.logged_implementation_plan(
            project_id, ('https://relay.example', 'key', 'model', 'responses'), None)


def test_mixed_dag_serial_panel_parallel_appends_and_root_last(tmp_path, monkeypatch):
    project_id, _, texts, pages, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 8)
    pages[0]['path'] = '/'
    pages[2].update(path='/#details', panelId='page1')
    for page in pages:
        page['evidence'] = ['index.html', 'style.css']
    owners = module.implementation_source_owners(texts, pages)
    paths = {p['id']: module.page_implementation_paths(texts, p, owners) for p in pages}
    edges, deps, depth = module.build_page_conflict_dag(texts, pages, paths, owners)
    assert deps[0] == set(range(1, 8)) and deps[2] == {1}
    assert edges[1] == [0, 2] and depth[1] == 2
    assert all(not deps[i] for i in range(3, 8))
    calls = []
    parallel = asyncio.Event()
    anchor = '<section id="page1">'

    async def respond(messages, channel, *, images=()):
        payload = json.loads(messages[1]['content'])
        pid = payload['target_page']['id']
        calls.append(pid)
        prior = [p['page_id'] for p in payload['prior_pages_applied']]
        edits = [{'path': 'style.css', 'op': 'append', 'new': f'.{pid} {{ display: grid; }}'}]
        if pid == 'p1':
            await parallel.wait()
            edits.append({'path': 'index.html', 'old': anchor + 'Page 1', 'new': anchor + 'Updated'})
        elif pid == 'p3':
            parallel.set()
        elif pid == 'p2':
            assert 'p1' in prior and anchor + 'Updated' in payload['current_source_after_previous_page_stages']['index.html']
            edits.append({'path': 'index.html', 'old': anchor, 'new': '<section id="page1" hidden>'})
        elif pid == 'p0':
            assert prior == [f'p{i}' for i in range(1, 8)]
        return _proposal(pid, *edits)

    asyncio.run(_run_dag(monkeypatch, project_id, respond))
    assert sorted(calls) == [f'p{i}' for i in range(8)]
    files = json.loads(module.implementation_plan_file(project_id).read_text())['files']
    assert '<section id="page1" hidden>Updated' in files['index.html']['after']
    assert files['style.css']['after'].splitlines()[-8:] == [f'.p{i} {{ display: grid; }}' for i in range(8)]


def test_waiting_page_snapshots_only_when_slot_opens(tmp_path, monkeypatch):
    project_id, _, _, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(module, 'PLAN_GENERATION_CONCURRENCY', 3)
    release = asyncio.Event()

    async def respond(messages, channel, *, images=()):
        payload = json.loads(messages[1]['content'])
        pid = payload['target_page']['id']
        if pid in ('p1', 'p2'):
            await release.wait()
        if pid == 'p3':
            release.set()
            assert [p['page_id'] for p in payload['prior_pages_applied']] == ['p0']
            assert '.p0 {' in payload['current_source_after_previous_page_stages']['style.css']
        return _proposal(pid, {'path': 'style.css', 'op': 'append', 'new': f'.{pid} {{ color: red; }}'})

    asyncio.run(_run_dag(monkeypatch, project_id, respond))


@pytest.mark.parametrize('cancel', [False, True])
def test_dag_drains_running_pages_and_skips_queue(tmp_path, monkeypatch, cancel):
    project_id, _, _, _, progress = _setup_shared_plan_fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(module, 'PLAN_GENERATION_CONCURRENCY', 2)
    started, exited = set(), set()
    ready = asyncio.Event()

    async def respond(messages, channel, *, images=()):
        pid = json.loads(messages[1]['content'])['target_page']['id']
        started.add(pid)
        if len(started) == 2:
            ready.set()
        try:
            await ready.wait()
            if not cancel and pid == 'p0':
                raise RuntimeError('generation failed')
            await asyncio.Future()
        finally:
            await asyncio.sleep(0)
            exited.add(pid)

    async def exercise():
        task = asyncio.create_task(_run_dag(monkeypatch, project_id, respond))
        await asyncio.wait_for(ready.wait(), 5)
        if cancel:
            task.cancel()
        with pytest.raises(asyncio.CancelledError if cancel else RuntimeError):
            await task
        assert started == exited == {'p0', 'p1'}
        path = module.implementation_plan_file(project_id)
        assert progress[path]['active'] == 0 and not path.exists()

    asyncio.run(exercise())


def test_rebase_crossing_append_boundary_returns_409(tmp_path, monkeypatch):
    project_id, root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 2)
    calls = []
    first_response = asyncio.Event()
    rule = '#page1 { color: #111; }'
    added = '.added { color: red; }'

    async def respond(messages, channel, *, images=()):
        payload = json.loads(messages[1]['content'])
        pid = payload['target_page']['id']
        calls.append(pid)
        if pid == 'p0':
            first_response.set()
            return _proposal(pid, {'path': 'style.css', 'old': '--brand: #111;', 'new': '--brand: #222;'},
                             {'path': 'style.css', 'op': 'append', 'new': added})
        await first_response.wait()
        old = '--brand: #111;'
        if payload['prior_pages_applied']:
            # Unique in the staged draft, but cannot safely replace across ordered chunks.
            old = rule + '\n' + added
            assert old in payload['current_source_after_previous_page_stages']['style.css']
        return _proposal(pid, {'path': 'style.css', 'old': old, 'new': old.replace('#111', '#333')})

    with pytest.raises(module.HTTPException) as exc:
        asyncio.run(_run_dag(monkeypatch, project_id, respond))
    assert exc.value.status_code == 409 and 'style.css' in exc.value.detail
    assert calls.count('p1') == 2 and calls.count('p0') == 1
    assert not module.implementation_plan_file(project_id).exists()
    assert (root / 'style.css').read_text() == texts['style.css']


def test_translation_node_loss_stops_generation_without_retry(tmp_path, monkeypatch):
    project_id, root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 1)
    node = '<p class="setup-intro-label" data-en="Private translation">提示</p>'
    texts['index.html'] = texts['index.html'].replace('Page 0', node)
    texts['app.js'] += "document.querySelectorAll('[data-en]'); el.textContent = tr(el.dataset.zh, el.dataset.en);"
    for path, text in texts.items():
        (root / path).write_text(text)
    calls = []

    async def respond(messages, channel, *, images=()):
        calls.append(messages)
        assert 'data-en' in messages[0]['content']
        anchors = json.loads(messages[1]['content'])['protected_dom_anchors']['index.html']
        assert 'page0' in anchors['ids'] and 'data-en' in anchors['data_attributes']
        assert 'Private translation' not in str(anchors)
        return _proposal('p0', {'path': 'index.html', 'old': node, 'new': '<svg></svg>'})

    monkeypatch.setattr(module, 'chat_with_channel', respond)
    result = asyncio.run(module.run_implementation_job(project_id, ('https://relay.example', 'key', 'model', 'responses')))
    assert result['status'] == 'failed' and result['reason'] == 'unsafe_presentation'
    assert len(calls) == 1 and 'Private translation' not in str(result)
    assert not module.implementation_plan_file(project_id).exists()
    assert (root / 'index.html').read_text() == texts['index.html']


def test_seven_page_job_with_scoped_hide_and_ordinary_match_retry(tmp_path, monkeypatch):
    project_id, root, texts, pages, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 7)
    title = '#workspace #project .setup-columns .setup-result:has(#projectNext:enabled) #projectChecksTitle { display:none; }'
    texts['style.css'] += title
    (root / 'style.css').write_text(texts['style.css'])
    attempts = []

    async def respond(messages, channel, *, images=()):
        pid = json.loads(messages[1]['content'])['target_page']['id']
        attempts.append(pid)
        if pid == 'p0':
            if attempts.count(pid) == 1:
                return _proposal(pid, {'path': 'index.html', 'old': 'missing', 'new': 'ignored'})
            return _proposal(pid, {'path': 'style.css', 'old': title, 'new': title + ' #project .caption{color:blue}'})
        return _proposal(pid, {'path': 'index.html', 'old': 'Page ' + pid[1:], 'new': 'Updated ' + pid[1:]})

    monkeypatch.setattr(module, 'chat_with_channel', respond)
    result = asyncio.run(module.run_implementation_job(project_id, ('https://relay.example', 'key', 'model', 'responses')))
    assert result['status'] == 'ready'
    assert [row['page_id'] for row in result['proposal']['coverage']] == [page['id'] for page in pages]
    assert attempts.count('p0') == 2 and len(attempts) == 8
    assert all((root / path).read_text() == text for path, text in texts.items())


def test_setup_navigation_scope_hide_is_corrected_and_rechecked(tmp_path, monkeypatch):
    project_id, root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 1)
    original = "#project.setup-workspace > .setup-route-rail { display: flex; }"
    hidden = "#project.setup-workspace > .setup-route-rail { display: none; }"
    texts['index.html'] = texts['index.html'].replace('<main>', '<main id="project" class="setup-workspace"><nav class="setup-route-rail">导航</nav>')
    texts['style.css'] += original + '\n'
    for path, text in texts.items():
        (root / path).write_text(text)
    calls = []

    async def respond(messages, channel, *, images=()):
        calls.append(messages)
        if len(calls) == 1:
            return _proposal('p0', {'path': 'style.css', 'old': original, 'new': hidden})
        assert '仅定向恢复原导航' in messages[-1]['content']
        return _proposal('p0', {'path': 'style.css', 'old': original, 'new': original.replace('display: flex', 'display: block')})

    monkeypatch.setattr(module, 'chat_with_channel', respond)
    result = asyncio.run(module.run_implementation_job(project_id, ('https://relay.example', 'key', 'model', 'responses')))
    assert result['status'] == 'ready', result
    assert len(calls) == 2
    assert 'display: none' not in (root / 'style.css').read_text()
    assert result['proposal']['render_check']['correction_requests_used'] == 1
    assert 'setup-route-rail' in (root / 'style.css').read_text()



def test_setup_navigation_scope_hide_still_fails_closed(tmp_path, monkeypatch):
    project_id, root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 1)
    original = "#project.setup-workspace > .setup-route-rail { display: flex; }"
    hidden = "#project.setup-workspace > .setup-route-rail { display: none; }"
    texts['index.html'] = texts['index.html'].replace('<main>', '<main id="project" class="setup-workspace"><nav class="setup-route-rail">导航</nav>')
    texts['style.css'] += original + '\n'
    for path, text in texts.items():
        (root / path).write_text(text)
    calls = []

    async def respond(messages, channel, *, images=()):
        calls.append(messages)
        return _proposal('p0', {'path': 'style.css', 'old': original, 'new': hidden})

    monkeypatch.setattr(module, 'chat_with_channel', respond)
    result = asyncio.run(module.run_implementation_job(project_id, ('https://relay.example', 'key', 'model', 'responses')))
    assert result['status'] == 'failed' and result['reason'] == 'scope'
    assert len(calls) == 2
    assert (root / 'style.css').read_text() == texts['style.css']


@pytest.mark.parametrize('match_failure', [False, True])
def test_unsafe_side_track_gets_one_repair_then_is_rechecked(tmp_path, monkeypatch, match_failure):
    project_id, root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 1)
    calls = []

    async def respond(messages, channel, *, images=()):
        calls.append(messages)
        assert '主列和副列' in messages[0]['content']
        if match_failure and len(calls) == 1:
            return _proposal('p0', {'path': 'index.html', 'old': 'missing', 'new': 'Updated'})
        if match_failure:
            assert '逐字复制唯一 old' in messages[-1]['content'] and '主副列' in messages[-1]['content']
        css = "body[data-workspace-stage='setup'] #project .setup-columns {grid-template-columns: minmax(0, 1fr) minmax(220px, 25%)}"
        return _proposal('p0', {'path': 'style.css', 'op': 'append', 'new': css})

    monkeypatch.setattr(module, 'chat_with_channel', respond)
    result = asyncio.run(module.run_implementation_job(project_id, ('https://relay.example', 'key', 'model', 'responses')))
    assert result['status'] == 'failed' and result['reason'] == 'side_track'
    assert result['page_id'] == 'p0' and 'setup-columns' not in str(result)
    assert len(calls) == 2
    if match_failure:
        assert '逐字复制唯一 old' in calls[-1][-1]['content']
    else:
        assert '安全检查拦截了局部布局' in calls[-1][-1]['content']
    assert not module.implementation_plan_file(project_id).exists()
    assert (root / 'style.css').read_text() == texts['style.css']


def test_retry_sends_diagnostic_not_large_rejected_json(tmp_path, monkeypatch):
    project_id, _, _, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, 1)
    calls = []

    async def respond(messages, channel, *, images=()):
        calls.append(messages)
        if len(calls) == 1:
            return _proposal('p0', {'path': 'index.html', 'old': 'missing', 'new': 'REJECTED' * 5000})
        assert messages[:2] == calls[0]
        assert 'REJECTED' not in str(messages) and len(str(messages[2:])) < 1500
        assert 'index.html' in json.loads(messages[2]['content'])['rejected']
        return _proposal('p0', {'path': 'index.html', 'old': 'Page 0', 'new': 'Updated'})

    asyncio.run(_run_dag(monkeypatch, project_id, respond))
    assert len(calls) == 2


def test_shared_file_external_modification_during_generation_returns_409(tmp_path, monkeypatch):
    async def exercise():
        project_id, source_root, texts, _, _ = _setup_shared_plan_fixture(tmp_path, monkeypatch, page_count=2)

        async def respond(messages, channel, *, images=()):
            payload = json.loads(messages[1]['content'])
            page_id = payload['target_page']['id']
            idx = int(page_id[1:])
            if page_id == 'p0':
                # Simulate external edit on disk while generation is in flight
                (source_root / 'style.css').write_text(texts['style.css'] + '\n/* external */\n', encoding='utf-8')
            return json.dumps({
                'coverage': {'page_id': page_id, 'component': f'#page{idx}', 'files': ['style.css'],
                             'summary': 'Style edit', 'consistency': 'OK'},
                'edits': [{'path': 'style.css', 'old': f'#page{idx} {{ color: #{idx}{idx}{idx}; }}',
                           'new': f'#page{idx} {{ color: #999; }}'}],
            })

        monkeypatch.setattr(module, 'chat_with_channel', respond)
        with pytest.raises(module.HTTPException) as exc:
            await module.logged_implementation_plan(
                project_id, ('https://relay.example', 'key', 'model', 'responses'), None)
        assert exc.value.status_code == 409
        assert 'Source changed while generating' in str(exc.value.detail)
        assert not module.implementation_plan_file(project_id).exists()

    asyncio.run(exercise())


def test_implementation_job_status_reports_heartbeat_without_writing_disk(tmp_path, monkeypatch):
    async def exercise():
        monkeypatch.setattr(module.settings, 'data_dir', tmp_path / 'data')
        project_id = 'heartbeat-ro-test'
        project_dir = tmp_path / 'data' / 'projects' / project_id
        project_dir.mkdir(parents=True)
        marker = project_dir / 'implementation-job.json'
        marker.write_text('{"id":"t1","status":"running"}', encoding='utf-8')
        before = (marker.stat().st_mtime_ns, marker.read_bytes())

        monkeypatch.setattr(module, 'project_record', lambda pid: {'id': pid})
        plan_file = module.implementation_plan_file(project_id)
        progress = {plan_file: {'status': 'running', 'completed': 3, 'total': 8, 'active': 3}}
        monkeypatch.setattr(module, 'implementation_progress', progress)
        blocker = asyncio.Event()
        task = asyncio.create_task(blocker.wait())
        jobs_map = {module.implementation_job_key(project_id): task}
        monkeypatch.setattr(module, 'implementation_jobs', jobs_map)
        try:
            status = await module.implementation_job_status(project_id)
            assert status['status'] == 'running'
            assert status['alive'] is True
            assert isinstance(status['heartbeat_at'], str) and status['heartbeat_at']
            assert status['completed'] == 3 and status['active'] == 3
            # Read-only endpoint must not mutate files or the backing progress dict
            assert 'alive' not in progress[plan_file]
            assert (marker.stat().st_mtime_ns, marker.read_bytes()) == before
        finally:
            blocker.set()
            await task

    asyncio.run(exercise())
