import asyncio
import json
import re
import shutil
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest

from frontloom import app as service


def test_inventory_budget_reserves_time_for_persistence_and_status_polling():
    assert service.INVENTORY_TOTAL_BUDGET_SECONDS == 1820
    assert service.INVENTORY_FINALIZE_RESERVE_SECONDS == 20
    assert service.INVENTORY_SOURCE_BUDGET_SECONDS == 1200
    assert service.INVENTORY_SUMMARY_RESERVE_SECONDS == 600


def test_retry_job_accepts_only_unfinished_confirmed_page_ids(tmp_path, monkeypatch):
    from fastapi import HTTPException
    pid = 'incremental-retry'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>source</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {
        'path': str(root), 'pages': [
            {'id': 'done', 'selected': True, 'analysis_status': 'ready', 'sources': ['index.html']},
            {'id': 'todo', 'selected': True, 'analysis_status': 'incomplete', 'sources': ['index.html']},
        ],
        'analysis': {'scope_version': 'scope-v1', 'inventory_confirmed': True,
                     'confirmed_page_ids': ['done', 'todo'], 'on_demand': True},
    }})
    calls = []

    async def fake_job(payload, request, version, *, selected=False):
        calls.append((payload.retry_page_ids, selected, version))
        return {'status': 'ready'}

    monkeypatch.setattr(service, 'run_analysis_job', fake_job)

    async def exercise():
        payload = service.AnalyzeInput(project_id=pid, scope_version='scope-v1', retry_page_ids=['todo'])
        await service.start_analysis_job(payload, SimpleNamespace(headers={}))
        task = service.analysis_jobs[service.workspace_data(), pid]
        await task
        assert calls == [(['todo'], True, 'scope-v1')]
        with pytest.raises(HTTPException) as caught:
            await service.start_analysis_job(service.AnalyzeInput(
                project_id=pid, scope_version='scope-v1', retry_page_ids=['done']), SimpleNamespace(headers={}))
        assert caught.value.status_code == 409
        pages = service.project_record(pid)['pages']
        next(page for page in pages if page['id'] == 'todo').update(
            retry_reason_category='auth_or_provider_config', retry_attempts=2)
        service.store(pid, {'pages': pages})
        with pytest.raises(HTTPException) as blocked:
            await service.start_analysis_job(service.AnalyzeInput(
                project_id=pid, scope_version='scope-v1', retry_page_ids=['todo']), SimpleNamespace(headers={}))
        assert blocked.value.status_code == 409

    asyncio.run(exercise())


def test_rediscovery_deselects_legacy_aliases_and_local_panels_without_losing_briefs(tmp_path, monkeypatch):
    pid = "legacy-pages"
    root = tmp_path / "source"
    root.mkdir()
    (root / "index.html").write_text("<main>source</main>")
    monkeypatch.setattr(service.settings, "allowed_project_roots", str(root))
    monkeypatch.setattr(service.settings, "data_dir", tmp_path / "data")
    prior = [
        {"id": "home-old", "path": "/", "title": "Whole site title", "selected": True, "document": "home brief"},
        {"id": "briefs-old", "path": "/#briefs", "title": "briefs", "selected": True, "document": "alias brief"},
        {"id": "panel-old", "route": "/#projectHistory", "title": "Saved projects", "selected": True, "document": "panel brief"},
    ]
    service.save_projects({pid: {"path": str(root), "pages": prior, "analysis": {}}})
    candidates = [
        {"id": "setup", "stable_key": "setup", "route": "/#setup", "path": "/#setup", "title": "Project setup", "aliases": ["/"], "panelId": ""},
        {"id": "inventory", "stable_key": "inventory", "route": "/#inventory", "path": "/#inventory", "title": "Inventory", "panelId": ""},
    ]
    skipped = [
        {"kind": "route_alias", "path": "/", "canonical_path": "/#setup", "reason": "root aliases setup"},
        {"kind": "route_alias", "path": "/#briefs", "canonical_path": "/#inventory", "reason": "briefs aliases inventory"},
        {"path": "/#projectHistory", "reason": "local panel"},
    ]
    service.publish_candidates(pid, candidates, skipped, None, deep=True)
    project = service.project_record(pid)
    saved = {page['id']: page for page in project['pages'] + project['archived_pages']}
    assert {p['id'] for p in project['archived_pages']} == {'home-old', 'briefs-old', 'panel-old'}
    assert saved['home-old']['path'] == '/'
    assert saved['home-old']['selected'] is False
    assert saved['home-old']['document'] == 'home brief'
    setup = next(p for p in project['pages'] if p['path'] == '/#setup')
    assert saved['home-old']['merged_into'] == setup['id']
    assert not setup['selected'] and not setup.get('document')
    assert saved["briefs-old"]["selected"] is False
    assert saved["briefs-old"]["document"] == "alias brief"
    assert saved["briefs-old"]["discovery"] == "legacy_excluded"
    assert saved["panel-old"]["selected"] is False
    assert saved["panel-old"]["document"] == "panel brief"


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
        deadlines = []

        async def discover(*args):
            return candidates, 2

        async def analyze(run, index, root, page, pages, task, attempt, *args, **kwargs):
            nonlocal active, peak
            deadlines.append(kwargs['deadline'])
            active += 1
            peak = max(peak, active)
            if active == service.INVENTORY_CONCURRENCY:
                entered.set()
            await release.wait()
            active -= 1
            return page | {'evidence': [], 'evidence_refs': []}

        async def summarize(*args, deadline):
            assert deadline - deadlines[0] == pytest.approx(180)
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
            assert len(deadlines) == 11
            assert len(set(deadlines)) == 1
            assert 180 < deadlines[0] - asyncio.get_running_loop().time() <= 280
            reopened = service.get_project(pid)
            assert reopened['analysis']['repaired_title_count'] == 2
            assert len(reopened['pages']) == 11
            assert reopened['inventory_job']['status'] == 'ready'
            assert reopened['pages'][0]['id'] == first and reopened['pages'][0]['selected']
        finally:
            release.set()
            service.analysis_jobs.pop((service.workspace_data(), pid))


@pytest.mark.parametrize('blocked_stage', ['summary', 'image_plan'])
def test_verified_pages_are_visible_before_model_wait_expires(tmp_path, monkeypatch, blocked_stage):
    pid = 'slow-inventory'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text(
        '<title>Home</title><main>Verified page<section id="summaryPanel">Summary</section></main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(service, 'INVENTORY_TOTAL_BUDGET_SECONDS', 1)
    monkeypatch.setattr(service, 'INVENTORY_FINALIZE_RESERVE_SECONDS', 0.2)
    service.save_projects({pid: {'path': str(root), 'pages': []}})

    async def exercise():
        source_started, finish_source, model_waiting = (asyncio.Event() for _ in range(3))

        async def chat(messages, request):
            body = json.loads(messages[1]['content'])
            if 'structure' in body:
                return '{"pages": []}'
            if 'chunks' in body:
                source_started.set()
                await finish_source.wait()
                return json.dumps({'observations': [dict(ref=c['ref'], purpose='Home') for c in body['chunks']]})
            if blocked_stage == 'image_plan' and 'task' in body:
                return '{"summary": "Site summary"}'
            model_waiting.set()
            await asyncio.Future()

        monkeypatch.setattr(service, 'chat', chat)
        monkeypatch.setattr(service, 'INVENTORY_REQUEST_LIMIT', asyncio.Semaphore(8))
        await service.start_analysis_job(service.AnalyzeInput(project_id=pid, scope='full'), SimpleNamespace(headers={}))
        owner = (service.workspace_data(), pid)
        job = service.analysis_jobs[owner]
        try:
            await asyncio.wait_for(source_started.wait(), 0.5)
            before = service.get_project(pid)
            assert [p['path'] for p in before['pages']] == ['/']
            skipped, = before['inventory_skipped_panels']
            assert skipped['path'] == '/#summaryPanel'
            assert 'index.html' in skipped['reason']
            finish_source.set()
            await asyncio.wait_for(model_waiting.wait(), 0.5)
            running = await service.analysis_job_status(pid)
            during = service.get_project(pid)
            page, = during['pages']
            assert running['status'] == 'running'
            assert running['progress']['stage'] == ('summarizing' if blocked_stage == 'summary' else 'image_plan')
            assert during['inventory_job']['candidate_key'] == running['candidate_key']
            assert running['candidate_key'] != before['inventory_job']['candidate_key']
            assert page['id'] == before['pages'][0]['id']
            assert page['title'] == 'Home' and page['analysis_status'] == 'ready'
            assert page['evidence'] == ['index.html'] and page['evidence_refs']
            service.update_page(pid, page['id'], {'selected': True})

            result = await asyncio.wait_for(job, 2)
            assert result['status'] == 'incomplete'
            saved = service.get_project(pid)
            assert saved['inventory_skipped_panels'] == [skipped]
            assert saved['pages'][0]['evidence'] == page['evidence']
            assert saved['pages'][0]['selected'] is True
            gap, = [gap for gap in saved['inventory_gaps'] if gap['kind'] == blocked_stage]
            assert gap['error_type'] == 'TimeoutError'
        finally:
            if not job.done():
                job.cancel()
                await asyncio.gather(job, return_exceptions=True)
            service.analysis_jobs.pop(owner)

    asyncio.run(exercise())


@pytest.mark.parametrize('legacy_markup', [False, True])
def test_frontloom_inventory_recovers_large_source_timeout_for_five_routes(tmp_path, monkeypatch, legacy_markup):
    pid = 'frontloom-shell'
    root = tmp_path / 'source'
    root.mkdir()
    static = Path(service.__file__).parent / 'static'
    shutil.copytree(static, root / 'frontloom' / 'static')
    if legacy_markup:
        # 8795 复测时，被盘点的源码快照有阶段导航，但没有这两种标记。
        entry = root / 'frontloom' / 'static' / 'index.html'
        markup = re.sub(r' data-inventory-(?:route|alias-for)="[^"]*"', '', entry.read_text())
        entry.write_text(markup.replace('href="#setup" aria-current="step"', 'href="#setup" aria-current="location"'))
    aliases = {'/#projectHistory': '/#setup', '/#project': '/#setup', '/#briefs': '/#inventory', '/#design-review': '/#design', '/#implementationReview': '/#implementation'}
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    if not legacy_markup:
        aliases.pop('/#design-review')
    monkeypatch.setattr(service.page_analysis, 'SOURCE_REQUEST_TIMEOUT_SECONDS', 0.1)
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    oversized = set()
    recovered = set()

    async def chat(messages, request):
        body = json.loads(messages[1]['content'])
        if 'structure' in body:
            source = 'frontloom/static/index.html'
            if any(record['source'] == source for record in body['structure']):
                return json.dumps({'pages': [
                    {'path': path, 'title': path, 'sources': [source]} for path in aliases
                ]})
            return '{"pages": []}'
        chunk, = body['chunks']
        ref = chunk['ref']
        if len(chunk['content']) >= 2048 and '.split' not in ref:
            oversized.add(ref)
            await asyncio.Future()
        if '.split' in ref:
            recovered.add(ref)
        return json.dumps({'observations': [{'ref': ref, 'purpose': '已核验'}]})

    async def summarize(*args, **kwargs):
        return {}

    async def remediate_plan(*args, **kwargs):
        return []

    async def exercise():
        monkeypatch.setattr(service, 'INVENTORY_REQUEST_LIMIT', asyncio.Semaphore(8))
        await service.logged_inventory(service.AnalyzeInput(project_id=pid, scope='full'),
                                       SimpleNamespace(headers={}), None)
        saved = service.get_project(pid)
        assert saved['source_read_status']['state'] == 'ready'
        assert {page['path'] for page in saved['pages']} == {
            '/', '/#setup', '/#inventory', '/#spec', '/#design', '/#implementation',
        } | (set() if legacy_markup else {'/#design-review'})
        assert all(page['analysis_status'] == 'ready' for page in saved['pages'])
        assert len(saved['inventory_skipped_panels']) == 10
        assert {item['path'] for item in saved['inventory_skipped_panels']} >= {
            '/#connectPanel', '/#pagesPanel', '/#implementationSkippedPanel',
        }
        assert {item['path']: item['canonical_path'] for item in saved['inventory_skipped_routes']} == aliases
        assert not saved['inventory_incomplete_candidates']
        assert oversized
        assert recovered == {ref + '.split1' + suffix for ref in oversized for suffix in 'ab'}

    monkeypatch.setattr(service, 'chat', chat)
    monkeypatch.setattr(service.page_analysis, 'summarize', summarize)
    monkeypatch.setattr(service.page_analysis, 'image_plan', remediate_plan)
    asyncio.run(exercise())


@pytest.mark.parametrize('first_call_times_out', [False, True])
def test_inventory_verifies_21_pages_sharing_57_chunks(tmp_path, monkeypatch, first_call_times_out):
    pid = 'shared-source-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('x' * 57)
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    candidates = [dict(title=str(i), path=f'/#{i}', route='/', stable_key=str(i), panelId='',
                       sources=['index.html']) for i in range(21)]
    chunks = [{'path': 'index.html', 'ref': str(i), 'range': [i, i + 1], 'lines': [1, 1],
               'content': 'x'} for i in range(57)]
    calls = Counter()
    monkeypatch.setattr(service.page_analysis, 'chunks_for', lambda *_: iter(chunks))

    async def discover(*args, **kwargs):
        return candidates, 0

    async def chat(msg, request):
        chunk, = json.loads(msg[1]['content'])['chunks']
        calls[chunk['ref']] += 1
        await asyncio.sleep(0)
        if first_call_times_out and chunk['ref'] == '0' and calls['0'] == 1:
            raise service.HTTPException(504, '中继超时')
        return json.dumps({'observations': [{'ref': chunk['ref'], 'purpose': 'verified'}]})

    async def summarize(run, pages, *args, **kwargs):
        assert len(pages) == 21
        assert all(len(page['evidence_refs']) == 57 for page in pages)
        return {}

    async def plan(*args, **kwargs):
        return []

    monkeypatch.setattr(service.page_analysis, 'discover', discover)
    monkeypatch.setattr(service.page_analysis, 'summarize', summarize)
    monkeypatch.setattr(service.page_analysis, 'image_plan', plan)
    monkeypatch.setattr(service, 'chat', chat)

    async def exercise():
        owner = (service.workspace_data(), pid)
        monkeypatch.setattr(service, 'INVENTORY_REQUEST_LIMIT', asyncio.Semaphore(8))
        await service.start_analysis_job(service.AnalyzeInput(project_id=pid, scope='full'), SimpleNamespace(headers={}))
        try:
            result = await asyncio.wait_for(service.analysis_jobs[owner], 5)
            assert result['status'] == 'ready', result
            expected_calls = {chunk['ref']: 1 for chunk in chunks}
            if first_call_times_out:
                expected_calls['0'] = 2
            assert calls == expected_calls
            saved = service.get_project(pid)['pages']
            assert len(saved) == 21
            assert all(page['confidence'] == 'source-verified' for page in saved)
        finally:
            service.analysis_jobs.pop(owner)
            service.analysis_progress.pop(owner)

    asyncio.run(exercise())


def test_incomplete_candidates_are_persisted_separately_from_selectable_pages(tmp_path, monkeypatch):
    pid = 'partial-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>test</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    candidate = {'title': 'Home', 'path': '/', 'route': '/', 'panelId': '', 'stable_key': 'home', 'sources': ['index.html']}

    async def discover(*args, **kwargs):
        return [candidate], 0

    async def analyze(*args, **kwargs):
        return candidate | {
            'analysis_status': 'incomplete', 'confidence': 'incomplete',
            'evidence': ['index.html'], 'evidence_refs': [{'path': 'index.html', 'range': [0, 8]}],
            'source_coverage': {'complete': False, 'files': {'index.html': {
                'read': [[0, 8]], 'missing': [[8, 16]]}},
                'missing_ranges': [{'path': 'index.html', 'range': [8, 16]}],
                'failed_dependencies': [{'path': 'index.html', 'range': [8, 16],
                                         'detail': '源码片请求超过 60 秒，补读一次后仍失败，按中继中断处理。'}]},
        }

    async def no_summary(*args):
        raise AssertionError('partial-only runs must not be summarized as complete')

    monkeypatch.setattr(service.page_analysis, 'discover', discover)
    monkeypatch.setattr(service.page_analysis, 'analyze_page', analyze)
    monkeypatch.setattr(service.page_analysis, 'summarize', no_summary)

    async def exercise():
        payload = service.AnalyzeInput(project_id=pid, scope='full')
        await service.start_analysis_job(payload, SimpleNamespace(headers={}))
        job = service.analysis_jobs[service.workspace_data(), pid]
        result = await job
        assert result['status'] == 'incomplete'
        assert result['incomplete_count'] == 1
        saved = service.get_project(pid)
        assert saved['inventory_job']['status'] == 'incomplete'
        saved_candidate = saved['inventory_incomplete_candidates'][0]
        assert saved_candidate['analysis_status'] == 'incomplete'
        assert saved_candidate['analysis_error'] == (
            '第 1 页『Home』（`/`）补读一次后仍未能完成分析，可能影响该页面的流程梳理和出图覆盖。'
            '已核验的源码事实已保留。')
        assert saved_candidate['source_coverage']['missing_ranges'] == [
            {'path': 'index.html', 'range': [8, 16]}]
        assert len(saved['pages']) == 1
        assert saved['pages'][0]['id'] and saved['pages'][0]['selected'] is False
        assert saved['pages'][0]['analysis_status'] == 'incomplete'
        service.analysis_jobs.pop((service.workspace_data(), pid))

    asyncio.run(exercise())


def test_mixed_inventory_keeps_failed_candidate_and_existing_brief_visible(tmp_path, monkeypatch):
    pid = 'mixed-analysis-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>candidate</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': [{
        'id': 'failed-page-id', 'title': 'Broken route', 'path': '/broken', 'stable_key': 'broken',
        'selected': True, 'document': '# Saved requirements', 'design_notes': 'Keep this note',
    }]}})
    ready = {'title': 'Ready route', 'path': '/ready', 'route': '/ready', 'panelId': '', 'stable_key': 'ready', 'sources': []}
    failed = {'title': 'Broken route', 'path': '/broken', 'route': '/broken', 'panelId': '', 'stable_key': 'broken', 'sources': []}

    async def discover(*args, **kwargs):
        return [ready, failed], 0

    async def analyze(run, index, root, page, *args, **kwargs):
        if page['stable_key'] == 'broken':
            raise RuntimeError('model unavailable for this route')
        return page | {'analysis_status': 'ready', 'evidence': [], 'evidence_refs': [],
                       'source_fingerprint': 'current', 'recommended': True}

    async def summarize(*args):
        return {}

    async def image_plan(*args):
        return []

    monkeypatch.setattr(service.page_analysis, 'discover', discover)
    monkeypatch.setattr(service.page_analysis, 'analyze_page', analyze)
    monkeypatch.setattr(service.page_analysis, 'summarize', summarize)
    monkeypatch.setattr(service.page_analysis, 'image_plan', image_plan)

    async def exercise():
        payload = service.AnalyzeInput(project_id=pid, scope='full')
        await service.start_analysis_job(payload, SimpleNamespace(headers={}))
        result = await service.analysis_jobs[service.workspace_data(), pid]
        saved = service.get_project(pid)
        assert result['status'] == 'incomplete'
        ready_page = next(page for page in saved['pages'] if page['stable_key'] == 'ready')
        failed_page = next(page for page in saved['pages'] if page['stable_key'] == 'broken')
        assert ready_page['analysis_status'] == 'ready'
        assert failed_page['analysis_status'] == 'failed'
        assert failed_page['analysis_error'] == '分析失败，可重新盘点或取消选择'
        assert failed_page['document'] == '# Saved requirements'
        assert failed_page['design_notes'] == 'Keep this note'
        assert saved['inventory_failed_candidates'] == [
            {'inventory_position': 2, 'title': 'Broken route', 'path': '/broken', 'stable_key': 'broken'}]
        frontend = (Path(service.__file__).parent / 'static' / 'briefs.js').read_text(encoding='utf-8')
        assert "page.analysis_status === 'incomplete' || page.analysis_status === 'failed'" in frontend
        assert '可重新盘点，或取消选择以忽略此页面。' in frontend
        service.analysis_jobs.pop((service.workspace_data(), pid))

    asyncio.run(exercise())


def test_discovered_candidates_remain_selectable_when_every_analysis_fails(tmp_path, monkeypatch):
    pid = 'failed-analysis-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>candidate</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': [{
        'id': 'manual-page', 'title': '手工页', 'path': '/manual', 'stable_key': 'manual-page',
        'priority': 'manual', 'confidence': 'user-defined', 'selected': True,
        'document': '# 手工文档', 'design_notes': '保留这条设计备注',
    }]}})
    routes = [('/', 'Home'), ('/about', 'About'), ('/news', 'News'), ('/contact', 'Contact')]
    candidates = []
    expected = []
    for position, (path, title) in enumerate(routes, 1):
        key = title.lower()
        source = f'{key}.html'
        (root / source).write_text('<link rel="stylesheet" href="shared.css"><main>candidate</main>')
        candidates.append({'title': title, 'path': path, 'route': path, 'panelId': '',
                           'stable_key': key, 'sources': [source]})
        expected.append({'inventory_position': position, 'title': title, 'path': path, 'stable_key': key})

    async def discover(*args, **kwargs):
        return candidates, 0

    monkeypatch.setattr(service.page_analysis, 'discover', discover)

    async def exercise():
        payload = service.AnalyzeInput(project_id=pid, scope='full')
        await service.start_analysis_job(payload, SimpleNamespace(headers={}))
        owner = (service.workspace_data(), pid)
        result = await service.analysis_jobs[owner]
        assert result['status'] == 'incomplete'
        assert '深度分析未能完成' in result['detail']
        assert result['failed_count'] == 4
        assert result['progress']['failed_candidates'] == expected
        saved = service.get_project(pid)
        manual = next(page for page in saved['pages'] if page['id'] == 'manual-page')
        discovered = [page for page in saved['pages'] if page['id'] != 'manual-page']
        assert manual['document'] == '# 手工文档'
        assert manual['design_notes'] == '保留这条设计备注'
        assert len(discovered) == 4
        assert all(page['analysis_status'] == 'failed' and page['id'] for page in discovered)
        assert saved['inventory_job']['status'] == 'incomplete'
        assert saved['inventory_failed_candidates'] == expected

        # A fresh project read must use the persisted gaps even without the job or its progress.
        service.analysis_jobs.pop(owner)
        service.analysis_progress.pop(owner)
        reopened = service.get_project(pid)
        assert reopened['inventory_job']['status'] == 'incomplete'
        assert reopened['inventory_job']['failed_count'] == 4
        assert reopened['inventory_failed_candidates'] == expected

    asyncio.run(exercise())


def test_retry_discovery_failure_preserves_previous_page_gaps_on_reload(tmp_path, monkeypatch):
    pid = 'failed-retry-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>candidate</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    failed = [{'inventory_position': 1, 'title': 'Home', 'path': '/', 'stable_key': 'home'}]
    incomplete = [{'inventory_position': 2, 'title': 'About', 'path': '/about', 'stable_key': 'about'}]
    service.save_projects({pid: {
        'path': str(root), 'pages': [],
        'source_read_status': {'state': 'incomplete', 'failed_count': 1},
        'inventory_failed_candidates': failed,
        'inventory_incomplete_candidates': incomplete,
    }})
    error_detail = '候选识别失败，请重试。'
    during_retry = {}

    async def discover(*args, **kwargs):
        during_retry.update(service.get_project(pid))
        raise service.HTTPException(502, error_detail)

    monkeypatch.setattr(service.page_analysis, 'discover', discover)

    async def exercise():
        owner = (service.workspace_data(), pid)
        payload = service.AnalyzeInput(project_id=pid, scope='full')
        await service.start_analysis_job(payload, SimpleNamespace(headers={}))
        result = await service.analysis_jobs[owner]
        service.analysis_jobs.pop(owner)
        service.analysis_progress.pop(owner)
        assert result == {'status': 'failed', 'detail': error_detail}
        assert during_retry['inventory_job']['status'] == 'running'
        assert during_retry['inventory_failed_candidates'] == failed
        assert during_retry['inventory_incomplete_candidates'] == incomplete
        reopened = service.get_project(pid)
        assert reopened['inventory_job'] == {'status': 'failed', 'detail': error_detail}
        assert reopened['inventory_failed_candidates'] == failed
        assert reopened['inventory_incomplete_candidates'] == incomplete

    asyncio.run(exercise())


@pytest.mark.parametrize('failure', ['deadline', 'relay'])
def test_inventory_finishes_from_complete_batches_when_merge_times_out(tmp_path, monkeypatch, failure):
    pid = 'merge-timeout-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('''
        <title>Home</title><main><h1>Home</h1><section id="infoPanel"></section></main>
        <a href="#setup" data-inventory-route="Setup">Setup</a>
        <a href="#project" data-inventory-alias-for="#setup">Project</a>
    ''')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(service.page_analysis, 'SUMMARY_MERGE_TIMEOUT_SECONDS', 0.05)
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    calls = Counter()
    journey = {'title': 'Get started', 'steps': [{'page': '/#setup', 'action': 'Connect'}]}

    async def analyze(run, index, root, page, *args, **kwargs):
        return page | {'evidence': ['index.html'], 'evidence_refs': [], 'purpose': 'x' * 10000,
                       'source_fingerprint': index.files['index.html']['sha256']}

    async def chat(msg, request):
        body = json.loads(msg[1]['content'])
        if 'structure' in body:
            return json.dumps({'pages': [{'path': '/#project', 'title': 'Project', 'sources': ['index.html']}]})
        rows = body['modules']
        if 'summary' in rows[0]:
            calls['merge'] += 1
            if failure == 'relay':
                raise service.HTTPException(524, 'relay timed out')
            await asyncio.Future()
        assert 'purpose' in rows[0], 'must not request a model-based plan after merge timeout'
        row, = rows
        path = row['path']
        calls[path] += 1
        return json.dumps({'summary': f'Summary {path}', 'journeys': [journey],
                           'design_system': {'mood': 'calm', 'palette': path},
                           'image_plan': [{'title': 'Cover', 'paths': ['/'], 'reason': 'Batch plan'}]})

    monkeypatch.setattr(service.page_analysis, 'analyze_page', analyze)
    monkeypatch.setattr(service, 'chat', chat)

    async def exercise():
        owner = (service.workspace_data(), pid)
        await service.start_analysis_job(service.AnalyzeInput(project_id=pid, scope='full'), SimpleNamespace(headers={}))
        try:
            result = await asyncio.wait_for(service.analysis_jobs[owner], 2)
            assert result['status'] == 'ready'
            assert service.analysis_progress[owner]['merge_fallback'] == 'completed_batches'
        finally:
            service.analysis_jobs.pop(owner)
            service.analysis_progress.pop(owner)
        saved = service.get_project(pid)
        assert saved['inventory_job']['status'] == 'ready'
        assert saved['inventory_gaps'] == []
        assert [page['path'] for page in saved['pages']] == ['/#setup', '/']
        assert all(page['analysis_status'] == 'ready' for page in saved['pages'])
        assert [item['path'] for item in saved['inventory_skipped_panels']] == ['/#infoPanel']
        assert [item['path'] for item in saved['inventory_skipped_routes']] == ['/#project']
        analysis = saved['analysis']
        assert analysis['summary'] == 'Summary /#setup\n\nSummary /'
        assert analysis['journeys'] == [journey]
        assert analysis['design_system'] == {'mood': 'calm'}
        assert [item['title'] for item in analysis['image_plan']] == ['Setup', 'Cover']
        assert [item['page_ids'] for item in analysis['image_plan']] == [[page['id']] for page in saved['pages']]
        assert calls == {'/': 1, '/#setup': 1, 'merge': 1}

    asyncio.run(exercise())


def test_summary_and_image_plan_gaps_survive_refresh_status(tmp_path, monkeypatch):
    pid = 'phase-gap-project'
    root = tmp_path / 'source'
    root.mkdir()
    (root / 'index.html').write_text('<main>verified</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    service.save_projects({pid: {'path': str(root), 'pages': []}})
    candidate = {'title': 'Home', 'path': '/', 'route': '/', 'panelId': '',
                 'stable_key': 'home', 'sources': ['index.html']}

    async def discover(*args, **kwargs):
        return [candidate], 0

    async def analyze(run, index, root, page, *args, **kwargs):
        return page | {'analysis_status': 'ready', 'evidence': ['index.html'], 'evidence_refs': [],
                       'source_fingerprint': index.files['index.html']['sha256'], 'recommended': True}

    async def summarize(*args):
        return {'summary': '', 'image_plan': [],
                '_summary_gap': {'kind': 'batches', 'failed_batches': [{'batch': 2, 'paths': ['/broken']}], 'total': 2},
                '_summary_batches': [{'batch': 1, 'paths': ['/'], 'summary': '已完成的分批摘要'}]}

    async def fail_plan(*args):
        raise RuntimeError('plan relay disconnected')

    monkeypatch.setattr(service.page_analysis, 'discover', discover)
    monkeypatch.setattr(service.page_analysis, 'analyze_page', analyze)
    monkeypatch.setattr(service.page_analysis, 'summarize', summarize)
    monkeypatch.setattr(service.page_analysis, 'image_plan', fail_plan)

    async def exercise():
        await service.start_analysis_job(service.AnalyzeInput(project_id=pid, scope='full'), SimpleNamespace(headers={}))
        result = await service.analysis_jobs[service.workspace_data(), pid]
        assert result['status'] == 'incomplete'
        service.analysis_jobs.pop((service.workspace_data(), pid))
        refreshed = service.get_project(pid)
        assert refreshed['inventory_job']['status'] == 'incomplete'
        assert '摘要批次未能完成：第 2 批（/broken）' in refreshed['inventory_job']['detail']
        assert '出图计划补正未能完成' in refreshed['inventory_job']['detail']
        assert [gap['kind'] for gap in refreshed['inventory_gaps']] == ['summary', 'image_plan']
        assert refreshed['inventory_gaps'][0]['failed_batches'] == [{'batch': 2, 'paths': ['/broken']}]
        assert refreshed['inventory_gaps'][1]['error_type'] == 'RuntimeError'
        assert refreshed['analysis']['summary'] == ''
        assert refreshed['analysis']['summary_fragments'] == [
            {'batch': 1, 'paths': ['/'], 'summary': '已完成的分批摘要'}]
        assert refreshed['analysis']['image_plan'] is None
        assert refreshed['pages'][0]['analysis_status'] == 'ready'

    asyncio.run(exercise())
