import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from frontloom import app, page_analysis, source_requests
from frontloom.project_repository import projects_file


@pytest.fixture
def seven_page_project(tmp_path, monkeypatch):
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    for name in ('plan_jobs', 'analysis_jobs', 'implementation_jobs', 'page_brief_jobs',
                 'shared_brief_jobs', 'active_design_generations', 'brief_source_caches'):
        monkeypatch.setattr(app, name, {})
    monkeypatch.setattr(app, 'active_source_reads', set())
    project_id = app.create_scratch_project(
        app.ScratchProjectInput(title='七页恢复验证', purpose='验证共享规则与页面差异')
    )['id']
    for index in range(2, 8):
        app.add_page(app.PageInput(project_id=project_id, title=f'页面{index}', purpose=f'页面{index}用途'))
    project = app.project_record(project_id)
    pages = project['pages']
    for index, page in enumerate(pages, start=1):
        page.update(document=f'# 旧简报{index}\n\n页面特有要求 {index}', document_origin='manual')
    ids = [page['id'] for page in pages]
    project['analysis'].update(
        scope='full', inventory_confirmed=True, confirmed_page_ids=ids,
        scope_version='seven-page-scope-v1', design_brief='', shared_revision='',
        summary=[f'证据页{index}：规则候选需回到上下文逐项核实。' + 'x' * 5000 for index in range(1, 8)],
    )
    app.store(project_id, {'analysis': project['analysis'], 'pages': pages})
    return project_id


def _block_first_merge(monkeypatch):
    calls = []

    async def fake_chat(messages, request=None):
        body = json.loads(messages[1]['content'])
        if 'sections' in body:
            calls.append('section')
            return f"## 保留材料 {calls.count('section')}\n候选内容仅供核对，不代表共识。"
        assert 'chapters' in body
        calls.append('merge')
        return source_requests.SHARED_STOP

    monkeypatch.setattr(app, 'chat', fake_chat)
    return calls


def _start_recovery(client, project_id):
    result = client.post(f'/api/projects/{project_id}/design-brief', json={
        'language': 'zh', 'expected_revision': '', 'request_id': 'synthetic-seven-page-merge',
    })
    assert result.status_code == 422, result.text
    assert '已保留分片材料' in result.json()['detail']


def test_seven_page_shared_merge_recovery_saves_once_and_resumes_briefs_and_design(seven_page_project, monkeypatch):
    calls = _block_first_merge(monkeypatch)
    project_id = seven_page_project
    before = app.project_record(project_id)
    with TestClient(app.app) as client:
        _start_recovery(client, project_id)
        saved = app.project_record(project_id)
        recovery = saved['analysis']['shared_brief_recovery']
        assert len(recovery['selected_page_ids']) == 7
        assert recovery['scope_version'] == 'seven-page-scope-v1'
        assert len(recovery['fragments']) >= 2
        assert all(fragment['content'] and fragment['source_fields'] for fragment in recovery['fragments'])
        assert saved['analysis']['design_brief'] == ''
        assert [page['document'] for page in saved['pages']] == [page['document'] for page in before['pages']]
        assert calls[-1] == 'merge' and calls.count('section') >= 2
        call_count = len(calls)

        repeated = client.post(f'/api/projects/{project_id}/design-brief', json={
            'language': 'zh', 'expected_revision': '', 'request_id': 'do-not-resend',
        })
        assert repeated.status_code == 409
        assert len(calls) == call_count

        view = client.get(f'/api/projects/{project_id}').json()
        assert view['analysis']['shared_brief_recovery']['id'] == recovery['id']
        assert view['analysis']['shared_brief_recovery_stale'] is False
        manual_direction = (
            '## 已核实的跨页共同规则\n'
            '只保存有逐页证据支持的共同视觉约束。\n\n'
            '## 未决项\n无法核实的规则与必需约束冲突保持未决。'
        )
        save = client.patch(f'/api/projects/{project_id}/design-brief', json={
            'expected_revision': '', 'design_brief': manual_direction, 'recovery_confirmed': True,
        })
        assert save.status_code == 200, save.text
        restored = client.get(f'/api/projects/{project_id}').json()
        assert restored['analysis']['design_brief'] == manual_direction
        assert 'shared_brief_recovery' not in restored['analysis']
        assert 'previous_design_brief' not in restored['analysis']
        assert [page['document'] for page in restored['pages']] == [page['document'] for page in before['pages']]

        async def fake_page_brief(messages, request=None):
            return '# 刷新后的页面简报\n\n保留页面差异并引用已确认的共享规则。'

        monkeypatch.setattr(app, 'chat', fake_page_brief)
        for page in restored['pages']:
            result = client.post(f"/api/pages/{project_id}/{page['id']}/document", json={'language': 'zh', 'mode': 'rewrite'})
            assert result.status_code == 200, result.text
            assert result.json()['document'].startswith('# 刷新后的页面简报')
        for page in app.project_record(project_id)['pages']:
            context = app.brief_material.document_context(app.project_record(project_id), page, [], [], {})
            assert context['shared_design_brief'] == manual_direction

        prompt = client.post('/api/designs/prompt', json={
            'project_id': project_id, 'page_id': restored['pages'][0]['id'], 'page_ids': [p['id'] for p in restored['pages']],
        })
        assert prompt.status_code == 200, prompt.text
        assert manual_direction in prompt.json()['prompt']
        assert '刷新后的页面简报' in prompt.json()['prompt']
        generated = AsyncMock(return_value={'id': 'synthetic-image', 'page_id': restored['pages'][0]['id']})
        monkeypatch.setattr(app, 'logged_design', generated)
        image = client.post('/api/designs/generate', json={
            'project_id': project_id, 'page_id': restored['pages'][0]['id'],
            'page_ids': [p['id'] for p in restored['pages']],
        })
        assert image.status_code == 200, image.text
        assert image.json()['id'] == 'synthetic-image'
        generated.assert_awaited_once()


def test_recovery_confirmation_expires_when_page_scope_changes(seven_page_project, monkeypatch):
    _block_first_merge(monkeypatch)
    project_id = seven_page_project
    with TestClient(app.app) as client:
        _start_recovery(client, project_id)
        project = app.project_record(project_id)
        page = project['pages'][0]
        page['selected'] = not page.get('selected', True)
        app.store(project_id, {'pages': project['pages']})
        stale_view = client.get(f'/api/projects/{project_id}').json()
        assert stale_view['analysis']['shared_brief_recovery_stale'] is True
        response = client.patch(f'/api/projects/{project_id}/design-brief', json={
            'expected_revision': '', 'design_brief': '旧范围的确认内容', 'recovery_confirmed': True,
        })
        assert response.status_code == 409, response.text
        current = app.project_record(project_id)
        assert current['analysis']['design_brief'] == ''
        assert current['analysis']['shared_brief_recovery']['fragments']


def test_manual_recovery_save_requires_review_and_preserves_concurrent_winner(seven_page_project, monkeypatch):
    calls = _block_first_merge(monkeypatch)
    project_id = seven_page_project
    with TestClient(app.app) as client:
        _start_recovery(client, project_id)
    count = len(calls)
    recovery_before = app.project_record(project_id)['analysis']['shared_brief_recovery']
    with pytest.raises(app.HTTPException) as unconfirmed:
        app.save_design_brief(project_id, app.DesignBriefUpdate(
            expected_revision='', design_brief='手工方向', recovery_confirmed=False,
        ))
    assert unconfirmed.value.status_code == 409
    assert app.project_record(project_id)['analysis']['shared_brief_recovery'] == recovery_before
    assert len(calls) == count

    project = app.project_record(project_id)
    project['analysis'].update(design_brief='并发窗口已保存的方向', shared_revision='winner-revision')
    app.store(project_id, {'analysis': project['analysis']})
    with pytest.raises(app.HTTPException) as conflict:
        app.save_design_brief(project_id, app.DesignBriefUpdate(
            expected_revision='', design_brief='手工核对后的方向', recovery_confirmed=True,
        ))
    assert conflict.value.status_code == 409
    assert len(calls) == count
    current = app.project_record(project_id)
    assert current['analysis']['design_brief'] == '并发窗口已保存的方向'
    assert current['analysis']['shared_brief_recovery'] == recovery_before

    saved = app.save_design_brief(project_id, app.DesignBriefUpdate(
        expected_revision='winner-revision', design_brief='手工核对后的方向', recovery_confirmed=True,
    ))
    assert saved['design_brief'] == '手工核对后的方向'
    latest = app.project_record(project_id)
    assert latest['analysis']['design_brief'] == '手工核对后的方向'
    assert latest['analysis']['previous_design_brief'] == {
        'content': '并发窗口已保存的方向', 'revision': 'winner-revision',
    }
    assert 'shared_brief_recovery' not in latest['analysis']
    assert len(latest['pages']) == 7
    assert len(calls) == count


def test_recovery_scope_change_is_visible_and_never_triggers_a_new_model_request(seven_page_project, monkeypatch):
    calls = _block_first_merge(monkeypatch)
    project_id = seven_page_project
    with TestClient(app.app) as client:
        _start_recovery(client, project_id)
    original_count = len(calls)
    changed = app.project_record(project_id)
    changed['analysis']['scope_version'] = 'seven-page-scope-v2'
    app.store(project_id, {'analysis': changed['analysis']})
    current = app.get_project(project_id)
    assert current['analysis']['shared_brief_recovery_stale'] is True
    with pytest.raises(app.HTTPException) as repeated:
        asyncio.run(app.draft_design_brief(project_id, None, app.BriefInput(expected_revision='', request_id='no-repeat')))
    assert repeated.value.status_code == 409
    assert len(calls) == original_count
    with pytest.raises(app.HTTPException) as unconfirmed:
        app.save_design_brief(project_id, app.DesignBriefUpdate(
            expected_revision='', design_brief='未经核实的旧范围方向', recovery_confirmed=False,
        ))
    assert unconfirmed.value.status_code == 409
    with pytest.raises(app.HTTPException, match='页面范围已变化'):
        app.save_design_brief(project_id, app.DesignBriefUpdate(
            expected_revision='', design_brief='人工重新核对当前范围后的方向', recovery_confirmed=True,
        ))
    assert app.project_record(project_id)['analysis']['shared_brief_recovery']
    assert app.project_record(project_id)['analysis']['design_brief'] == ''
    assert len(calls) == original_count


def test_recovery_size_limit_keeps_a_no_resend_marker_without_truncation(seven_page_project, monkeypatch):
    project_id = seven_page_project
    project = app.project_record(project_id)
    before = projects_file().read_bytes()
    oversized = [{'source_fields': ['summary.0'], 'content': 'x' * (256 * 1024 + 1)}]
    recovery = app.save_shared_brief_recovery(project_id, project, project['analysis'], oversized, 'oversize', None)
    assert recovery['content_available'] is False
    assert recovery['fragments'] == []
    assert recovery['source_fields'] == ['summary.0']
    assert projects_file().read_bytes() != before
    assert app.project_record(project_id)['analysis']['shared_brief_recovery'] == recovery
    monkeypatch.setattr(app, 'chat', AsyncMock(side_effect=AssertionError('must not resend model request')))
    with pytest.raises(app.HTTPException) as repeated:
        asyncio.run(app.draft_design_brief(project_id, None, app.BriefInput(expected_revision='', request_id='no-resend')))
    assert repeated.value.status_code == 409



def test_recovery_ui_is_explicit_and_resource_versions_are_synchronized():
    from pathlib import Path
    static = Path(__file__).parents[1] / 'frontloom' / 'static'
    html = (static / 'index.html').read_text(encoding='utf-8')
    briefs = (static / 'briefs.js').read_text(encoding='utf-8')
    assert 'id="sharedBriefRecovery"' in html
    assert 'id="sharedBriefRecoveryConfirmed"' in html
    assert '不会自动合并或保存' in html
    assert 'do not decide unknowns or required conflicts yourself' in html.lower()
    assert 'hasRecovery ||' in briefs
    assert 'recovery_confirmed:' in briefs
    assert 'do not resend the model request' in briefs
    resources = [file for file in static.rglob('*') if file.is_file() and file.suffix in {'.html', '.js', '.css'}]
    versions = {version for file in resources for version in __import__('re').findall(r'\?v=(\w+)', file.read_text(encoding='utf-8'))}
    assert versions == {'135'}


def test_shared_direction_guard_is_not_the_inventory_summary_fallback():
    results = [
        {'summary': '第一批页盘点', 'product_brief': '第一批产品目标', 'design_recommendation': '建议 A',
         'design_system': {'palette': '同一绿', 'spacing_unit': '8px'}, 'image_plan': [{'title': 'A'}]},
        {'summary': '第二批页盘点', 'product_brief': '第二批产品目标', 'design_recommendation': '建议 B',
         'design_system': {'palette': '同一绿', 'spacing_unit': '12px'}, 'image_plan': [{'title': 'B'}]},
    ]
    fragments = [{'paths': ['/a']}, {'paths': ['/b']}]
    summary = page_analysis.summary_from_batches(results, fragments, [])
    assert summary['summary'] == '第一批页盘点\n\n第二批页盘点'
    assert summary['product_brief'] == '第一批产品目标\n\n第二批产品目标'
    assert summary['design_system'] == {'palette': '同一绿'}
    assert summary['_batch_image_plans'] == [(['/a'], [{'title': 'A'}]), (['/b'], [{'title': 'B'}])]
    assert 'shared_brief_recovery' not in summary
    assert source_requests.SHARED_STOP == '[[MERGE_BLOCKED]]'
