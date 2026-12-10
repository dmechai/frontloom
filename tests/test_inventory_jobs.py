import asyncio
from types import SimpleNamespace

from frontloom import app as service


def test_select_discovered_candidates_during_analysis(tmp_path, monkeypatch):
    pid = 'test-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>test</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    candidates = [dict(title=str(i), path=f'/{i}', stable_key=str(i), panelId='') for i in range(11)]

    async def exercise():
        entered, release = asyncio.Event(), asyncio.Event()
        active = peak = 0

        async def discover(*args):
            return candidates, 2

        async def analyze(run, index, root, page, pages, task, attempt, *args):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            if active == service.INVENTORY_CONCURRENCY:
                entered.set()
            await release.wait()
            active -= 1
            return page | {'evidence': [], 'evidence_refs': []}

        async def summarize(*args):
            return {}

        async def plan(*args):
            return []

        for name, fn in [('discover', discover), ('analyze_page', analyze), ('summarize', summarize), ('image_plan', plan)]:
            monkeypatch.setattr(service.page_analysis, name, fn)
        payload = service.AnalyzeInput(project_id=pid, scope='full')
        request = SimpleNamespace(headers={})
        assert service.get_project(pid)['inventory_job']['status'] == 'idle'
        await service.start_analysis_job(payload, request)
        job = service.analysis_jobs[service.workspace_data(), pid]
        try:
            await asyncio.wait_for(entered.wait(), 3)
            assert peak == service.INVENTORY_CONCURRENCY
            opened = service.get_project(pid)
            assert opened['inventory_job']['status'] == 'running'
            assert len(opened['pages']) == 11
            first = opened['pages'][0]['id']
            service.update_page(pid, first, {'selected': True})
            await service.start_analysis_job(payload, request)
            assert service.analysis_jobs[service.workspace_data(), pid] is job
            release.set()
            assert (await job)['status'] == 'ready'
            assert peak == service.INVENTORY_CONCURRENCY
            reopened = service.get_project(pid)
            assert reopened['analysis']['repaired_title_count'] == 2
            assert len(reopened['pages']) == 11
            assert reopened['inventory_job']['status'] == 'ready'
            assert reopened['pages'][0]['id'] == first and reopened['pages'][0]['selected']
        finally:
            release.set()
            service.analysis_jobs.pop((service.workspace_data(), pid))

    asyncio.run(exercise())
