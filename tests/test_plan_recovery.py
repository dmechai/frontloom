import asyncio
from io import BytesIO

import pytest
from PIL import Image
from frontloom import app as module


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
        pages = [dict(id=str(i), title=f'页面{i}', path=f'/{i}', document='文档' if i == 0 else '') for i in range(7)]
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
        first_job = module.plan_jobs[pid]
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
        await module.plan_jobs[pid]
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
