from types import SimpleNamespace

import pytest

from frontloom import app as service


MESSAGE = '出图计划补正未能完成，已保留核验通过的页面和摘要。当前计划暂不可用于出图。'


@pytest.fixture
def legacy(tmp_path, monkeypatch):
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(tmp_path))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    (tmp_path / 'index.html').write_text('<main>Home</main>')
    return {'path': str(tmp_path), 'pages': [{'id': 'home', 'path': '/', 'title': 'Home', 'analysis_status': 'ready'}],
            'analysis': {'scope': 'full', 'image_plan': None, 'plan_id': 'old'},
            'source_read_status': {'state': 'incomplete', 'failed_count': 0, 'detail': MESSAGE},
            'inventory_gaps': [{'kind': 'image_plan', 'detail': MESSAGE}]}


def test_rediscovery_clears_only_isolated_legacy_plan_gaps(legacy):
    mixed = legacy | {'inventory_failed_candidates': [{'path': '/missing'}]}
    service.save_projects({'legacy': legacy, 'mixed': mixed})
    for pid in ('legacy', 'mixed'):
        service.publish_candidates(pid, [], [], None, deep=True)
    saved = service.load_projects()
    assert saved['legacy']['source_read_status']['state'] == 'discovered'
    assert saved['legacy']['last_analysis_status'] == 'discovered'
    assert not saved['legacy'].get('last_analysis_success_at')
    assert saved['legacy']['inventory_gaps'] == []
    assert saved['mixed']['inventory_gaps'] == mixed['inventory_gaps']
    assert saved['mixed']['inventory_failed_candidates'] == mixed['inventory_failed_candidates']


def test_rediscovery_preserves_a_better_saved_page_title():
    prior = [{'id': 'p', 'stable_key': 'stable', 'path': '/#inventory', 'panelId': '', 'title': '源码盘点'}]
    candidate = {'stable_key': 'stable', 'path': '/#inventory', 'panelId': '', 'title': '盘点'}
    assert service.discovered_pages([candidate], prior)[0]['title'] == '源码盘点'


def test_rediscovery_deduplicates_candidates_by_route_and_preserves_saved_content(legacy):
    old_pages = [{
        'id': f'page-{index}', 'stable_key': f'old-{index}', 'path': f'/#page-{index}',
        'route': '/', 'panelId': f'page-{index}', 'title': f'旧命名{index}', 'selected': True,
        'document': f'# 已保存简报 {index}', 'design_notes': f'保留设计备注 {index}',
        'analysis_status': 'ready',
    } for index in range(7)]
    legacy['pages'] = old_pages
    legacy['artifacts'] = [{'id': 'design-0', 'page_id': 'page-0', 'filename': 'old.png'}]
    service.save_projects({'legacy': legacy})
    candidates = [{
        'stable_key': f'new-{index}', 'path': f'/#page-{index}', 'route': '/',
        'panelId': f'page-{index}', 'title': f'新命名{index}',
    } for index in range(7)]

    service.publish_candidates('legacy', candidates, [], None, deep=True)
    saved = service.project_record('legacy')
    assert len(saved['pages']) == 7
    assert [page['title'] for page in saved['pages']] == [f'旧命名{index}' for index in range(7)]
    assert [page['suggested_title'] for page in saved['pages']] == [f'新命名{index}' for index in range(7)]
    assert all(page['selected'] and page['document'] and page['design_notes'] for page in saved['pages'])
    assert saved['artifacts'] == legacy['artifacts']


@pytest.mark.parametrize('saved', [False, True])
def test_reconfirm_ready_source_independent_of_documents(legacy, saved):
    legacy['analysis'].update(on_demand=True, scope_version='scope', inventory_confirmed=True,
                              confirmed_page_ids=['home'], design_brief='已保存共享方向' if saved else '')
    legacy['pages'][0].update(selected=True, analysis_status='ready', document='# 已保存简报' if saved else '')
    legacy['source_read_status'] = {'state': 'ready', 'scope': 'selected'}
    service.save_projects({'legacy': legacy})

    result = service.confirm_scope(
        'legacy', service.InventoryScopeInput(selected_page_ids=['home']), SimpleNamespace(headers={})
    )

    assert result['analyzing'] is False
    assert (service.workspace_data(), 'legacy') not in service.analysis_jobs
    assert service.project_record('legacy')['pages'][0]['analysis_status'] == 'ready'


def test_saved_materials_do_not_hide_pending_source(legacy, monkeypatch):
    legacy['analysis'].update(on_demand=True, scope_version='scope', inventory_confirmed=True,
                              confirmed_page_ids=['home'], design_brief='已保存共享方向')
    legacy['pages'][0].update(selected=True, analysis_status='pending', document='# 已保存简报')
    legacy['source_read_status'] = {'state': 'ready', 'scope': 'selected'}
    service.save_projects({'legacy': legacy})
    monkeypatch.setattr(service.jobs, 'start', lambda table, key, work: work.close())
    monkeypatch.setattr(service, 'analysis_progress', {})
    assert service.confirm_scope('legacy', service.InventoryScopeInput(selected_page_ids=['home']),
                                 SimpleNamespace(headers={}))['analyzing']


def confirm():
    service.confirm_scope('legacy', service.InventoryScopeInput(selected_page_ids=['home']), SimpleNamespace(headers={}))
    return service.project_record('legacy')


@pytest.mark.parametrize('plan', [None, [{'id': 'old'}]])
def test_legacy_get_only_projects_warning_and_confirm_persists(legacy, plan):
    legacy['analysis']['image_plan'] = plan
    if plan:
        legacy.pop('inventory_gaps')
    service.save_projects({'legacy': legacy})
    path = service.projects_file()
    before = path.read_bytes(), path.stat().st_mtime_ns
    view = service.get_project('legacy')
    assert (path.read_bytes(), path.stat().st_mtime_ns) == before
    assert view['inventory_job']['status'] == 'ready'
    assert view['analysis']['inventory_legacy_notice']
    saved = confirm()
    assert saved['source_read_status']['state'] == 'ready'
    assert saved['inventory_gaps'] == saved['analysis']['inventory_gaps'] == []
    assert saved['analysis']['inventory_legacy_notice']
    assert 'plan_id' not in saved['analysis'] and 'image_plan' not in saved['analysis']


@pytest.mark.parametrize('field,extra', [
    ('source_read_status', {'detail': MESSAGE + '另有源码读取失败。'}),
    ('source_read_status', {'failed_count': 1}),
    ('analysis', {'inventory_gaps': [{'kind': 'summary'}]}),
    ('analysis', {'source_coverage': {'failed_candidates': 1}}),
    ('analysis', {'incomplete_candidates': [{'path': '/missing'}]}),
    ('page', {'analysis_error': '读取失败'}),
    ('page', {'source_coverage': {'complete': False}}),
    ('page', {'source_coverage': {'failed_dependencies': ['index.js']}}),
    ('project', {'inventory_failed_candidates': [{'path': '/missing'}]}),
])
def test_mixed_legacy_errors_survive_open_and_confirm(legacy, field, extra):
    legacy['analysis']['image_plan'] = [{'id': 'old'}]
    target = {'project': legacy, 'page': legacy['pages'][0], **legacy}[field]
    target.update(extra)
    service.save_projects({'legacy': legacy})
    for record in (service.get_project('legacy'), confirm(), service.get_project('legacy')):
        assert record['source_read_status'] == legacy['source_read_status']
        assert record['inventory_gaps'] == legacy['inventory_gaps']
        assert 'inventory_legacy_notice' not in record['analysis']
