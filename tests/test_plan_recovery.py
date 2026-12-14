import asyncio
import json
from io import BytesIO

import pytest
from PIL import Image
from frontloom import app as module


def test_independent_plan_pages_generate_concurrently_then_merge_in_page_order(tmp_path, monkeypatch):
    async def exercise():
        source_root = tmp_path / 'site'
        source_root.mkdir()
        texts = {'one.html': '<main>ONE</main>', 'two.html': '<main>TWO</main>', 'three.html': '<main>THREE</main>'}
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
            {'id': 'three', 'title': '第三页', 'path': '/three', 'selected': True,
             'document': '第三份简报', 'evidence': ['three.html：页面源码']},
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
        intermediate = []
        first_blocked = asyncio.Event()
        release_first = asyncio.Event()
        replies = []

        async def respond(messages, channel, *, images=()):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.02)
                state = progress[module.implementation_plan_file(project_id)]
                observed_active.append((state['active'], list(state['active_pages'])))
                payload = json.loads(messages[1]['content'])
                page_id = payload['target_page']['id']
                if page_id == 'one':
                    first_blocked.set()
                    await release_first.wait()
                elif page_id == 'three':
                    await first_blocked.wait()
                    for _ in range(100):
                        state = progress[module.implementation_plan_file(project_id)]
                        if state.get('generated', 0) >= 1:
                            intermediate.append(dict(state))
                            break
                        await asyncio.sleep(0.001)
                    release_first.set()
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
        assert max(count for count, _ in observed_active) == 2, observed_active
        state = progress[module.implementation_plan_file(project_id)]
        assert (state['completed'], state['merged'], state['generated'], state['total'], state['active']) == (3, 3, 3, 3, 0)
        assert intermediate and intermediate[0]['generated'] == 1
        assert intermediate[0]['completed'] == intermediate[0]['merged'] == 0
        assert set(replies) == {'one', 'two', 'three'}
        assert [item['page_id'] for item in result['coverage']] == ['one', 'two', 'three']
        assert result['diff'].index('one.html') < result['diff'].index('two.html') < result['diff'].index('three.html')
        assert module.implementation_plan_file(project_id).is_file()

    asyncio.run(exercise())


    assert module.plan_parallel_indices([
        {"home.html"}, {"shared.js", "one.css"}, {"shared.js", "two.css"}, {"about.html"},
    ]) == [0, 3]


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
        await asyncio.wait_for(first_job, 2)
        failed = module.project_record(pid)['plan_run']
        assert (failed['status'], failed['step'], failed['current'], failed['page_id']) == ('failed', 'page_document', 2, '1')
        assert ('524' if failure == '524' else '超时') in failed['failure_reason']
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
        legacy = dict(status='preparing', current=2, errors={'1': '已有错误'}, completed=failed['completed'])
        module.store(pid, {'plan_run': legacy})
        assert (await module.plan_run_status(pid))['failure_reason'] == '已有错误'
        assert module.project_record(pid)['plan_run'] == legacy | {'status': 'failed', 'failure_reason': '已有错误'}

    asyncio.run(scenario())
