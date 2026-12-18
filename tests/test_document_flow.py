import asyncio
import json
import re
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from frontloom import app
from frontloom.project_repository import projects_file


@pytest.fixture
def scratch(tmp_path, monkeypatch):
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    return app.create_scratch_project(app.ScratchProjectInput(title='书店', purpose='展示书籍和购买记录'))['id']


@pytest.mark.parametrize('category', ['dialog', 'state'])
def test_manual_child_requires_project_parent_and_trigger(scratch, category):
    parent = app.get_project(scratch)['pages'][0]
    fields = dict(project_id=scratch, title='确认', category=category, parent_id=parent['id'], trigger='点击保存')
    for invalid in ({'parent_id': 'missing'}, {'trigger': '  '}):
        with pytest.raises(app.HTTPException) as failure:
            app.add_page(app.PageInput(**(fields | invalid)))
        assert failure.value.status_code == 422
    child = app.add_page(app.PageInput(**fields))
    saved = app.get_project(scratch)['pages']
    assert len(saved) == 2
    assert saved[1]['id'] == child['id'] != parent['id']
    assert saved[1]['category'] == category and saved[1]['parent_id'] == parent['id']
    assert saved[1]['trigger'] == '点击保存'
    with pytest.raises(app.HTTPException):
        app.add_page(app.PageInput(**(fields | {'parent_id': child['id']})))


@pytest.mark.parametrize('count', [1, 2])
def test_scratch_document_flow(scratch, count, monkeypatch):
    monkeypatch.setattr(app, 'checked_source', lambda *_: pytest.fail('无源码项目不应读取源码'))
    if count == 2:
        app.add_page(app.PageInput(project_id=scratch, title='订单'))
    ids = [page['id'] for page in app.get_project(scratch)['pages']]
    scope = app.confirm_scope(scratch, app.InventoryScopeInput(selected_page_ids=ids), SimpleNamespace(headers={}))
    assert not scope['analyzing']
    app.save_design_brief(scratch, app.DesignBriefUpdate(expected_revision='', design_brief='浅色'))
    app.update_page(scratch, ids[0], {'document': '书籍封面'})
    view = app.get_project(scratch)
    assert view['analysis']['design_brief'] == '浅色'
    assert [p['document'] for p in view['pages']] == ['书籍封面'] + [''] * (count - 1)


@pytest.mark.parametrize('legacy', [None, ''])
def test_shared_conflict_and_read_only_reconciliation(scratch, legacy):
    project = app.project_record(scratch)
    project['analysis'].update(shared_revision=legacy, design_brief='旧方向')
    app.store(scratch, {'analysis': project['analysis']})
    app.commit_shared(scratch, project, project['analysis'], '新方向', None, 'request-1')
    path = projects_file()
    before = path.stat().st_mtime_ns, path.read_bytes()
    view = app.get_project(scratch)['analysis']
    assert view['shared_request_id'] == 'request-1'
    with pytest.raises(app.HTTPException) as exc:
        app.save_design_brief(scratch, app.DesignBriefUpdate(expected_revision='旧方向', design_brief='冲突'))
    assert exc.value.status_code == 409
    assert (path.stat().st_mtime_ns, path.read_bytes()) == before
    app.save_design_brief(scratch, app.DesignBriefUpdate(expected_revision=view['shared_revision'], design_brief='手写'))
    assert app.get_project(scratch)['analysis']['shared_request_id'] is None


def test_clean_shared_context_excludes_old_direction_without_losing_inventory(scratch):
    from frontloom import brief_material

    project = app.project_record(scratch)
    project['analysis']['design_brief'] = '旧冲突规则：不要带入新方向'
    project['analysis']['summary'] = '最新七页盘点'
    project['pages'] = [project['pages'][0]] + [
        {'id': f'page-{i}', 'title': f'第{i}页', 'path': f'/p{i}', 'purpose': f'用途{i}'}
        for i in range(2, 8)
    ]
    context = brief_material.shared_context(project, project['pages'], [], {}, include_existing=False)
    assert context['existing_design_brief'] == ''
    assert context['inventory_summary'] == '最新七页盘点'
    assert [page['path'] for page in context['pages']] == [page['path'] for page in project['pages']]


def test_clean_shared_commit_preserves_old_text_and_all_seven_pages(scratch):
    project = app.project_record(scratch)
    project['analysis'].update(design_brief='旧方向完整原文', shared_revision='old-revision')
    project['pages'] = [project['pages'][0]] + [
        {'id': f'page-{i}', 'title': f'第{i}页', 'path': f'/p{i}', 'document': f'原文简报{i}'}
        for i in range(2, 8)
    ]
    app.store(scratch, {'analysis': project['analysis'], 'pages': project['pages']})
    project = app.project_record(scratch)
    ids_before = [page['id'] for page in project['pages']]
    app.commit_shared(scratch, project, project['analysis'], '干净的新方向', None, 'once', preserve_previous=True)
    saved = app.project_record(scratch)
    assert saved['analysis']['design_brief'] == '干净的新方向'
    assert saved['analysis']['previous_design_brief'] == {'content': '旧方向完整原文', 'revision': 'old-revision'}
    assert [page['id'] for page in saved['pages']] == ids_before
    assert [page['document'] for page in saved['pages']] == [page['document'] for page in project['pages']]


@pytest.mark.parametrize('outcome', ['ascii', '中文', 'stalled', 'conflict', 'duplicate', 'concurrent', 'cancel', 'empty', 'oversized'])
def test_long_clean_shared_direction(scratch, monkeypatch, outcome):
    from frontloom import brief_material, source_requests as requests

    project = app.project_record(scratch)
    pages = [dict(project['pages'][0], id=f'p{i}', path=f'/{i}', title=f'页面{i}', document='')
             for i in range(7)]
    old = '绝不能带入的旧冲突规则'
    # 每条材料独占一批，实际走分片、限流、整理、最终合并和保存。
    project['analysis'].update(design_brief=old, shared_revision='old', scope='all',
                               summary=[f'src{i}:44 必须保留{i}px\n' + 'x' * 16000 for i in range(6)])
    app.store(scratch, {'analysis': project['analysis'], 'pages': pages})
    before = projects_file().read_bytes()
    calls = []
    payload = app.BriefInput(exclude_existing=True, expected_revision='old', request_id='once')
    tokens = [f'src{i}:44 必须保留{i}px' for i in range(6)]
    final = '## Shared invariants\n' + '\n'.join(tokens)

    async def send(msg, request):
        assert requests.size(msg) <= requests.DOCUMENT_LIMIT
        assert old not in str(msg)
        body = json.loads(msg[1]['content'])
        if 'sections' in body:
            calls.append('draft')
            token, = [t for t in tokens if t in str(body)]
            length = 4500 if outcome == 'stalled' else 4001
            return (token + '\n').ljust(length, 'x' if outcome == 'ascii' else '界')
        chapters = body['chapters']
        if '精简本组' in msg[0]['content']:
            calls.append('reduce')
            if len(calls) == 7:
                with pytest.raises(app.HTTPException) as busy:
                    await app.draft_design_brief(scratch, None, payload)
                assert busy.value.status_code == 409
            if outcome == 'cancel':
                raise asyncio.CancelledError
            if outcome == 'oversized':
                return '界' * 10000
            if outcome == 'empty':
                return ' '
            if outcome == 'conflict':
                return requests.SHARED_STOP
            if outcome == 'stalled':
                return chapters[0]
            return '\n'.join(c.splitlines()[0] for c in chapters)
        calls.append('merge')
        assert '\n'.join(chapters) == '\n'.join(tokens)
        if outcome == 'concurrent':
            app.save_design_brief(scratch, app.DesignBriefUpdate(expected_revision='old', design_brief='人工更新'))
        return final if outcome != 'duplicate' else final + '\n' + final

    monkeypatch.setattr(app, 'chat', send)

    def submit():
        return asyncio.run(app.draft_design_brief(scratch, None, payload))

    if outcome in ('ascii', '中文'):
        submit()
        assert calls == ['draft'] * 6 + ['reduce'] * (2 if outcome == 'ascii' else 3) + ['merge']
        saved = app.project_record(scratch)
        assert saved['analysis']['previous_design_brief'] == {'content': old, 'revision': 'old'}
        assert saved['analysis']['shared_request_id'] == 'once'
        assert saved['analysis']['design_brief'] == final
        payload.expected_revision = saved['analysis']['shared_revision']
        count = len(calls)
        with pytest.raises(app.HTTPException) as duplicate:
            submit()
        assert duplicate.value.status_code == 409 and len(calls) == count
        for page in saved['pages']:
            assert brief_material.document_context(saved, page, [], [], {})['shared_design_brief'] == final
    else:
        with pytest.raises(asyncio.CancelledError if outcome == 'cancel' else app.HTTPException) as error:
            submit()
        if outcome != 'cancel':
            assert error.value.status_code == {'concurrent': 409}.get(outcome, 422)
        if outcome == 'concurrent':
            assert app.project_record(scratch)['analysis']['design_brief'] == '人工更新'
        elif outcome in ('stalled', 'conflict', 'duplicate', 'empty', 'oversized'):
            recovered = app.project_record(scratch)
            assert recovered['analysis']['design_brief'] == old
            assert recovered['analysis']['shared_brief_recovery']['fragments']
            assert recovered['pages'] == pages
            assert projects_file().read_bytes() != before
        else:
            assert projects_file().read_bytes() == before
        assert calls.count('merge') == int(outcome in ('duplicate', 'concurrent'))
        assert calls.count('reduce') == {'stalled': 6, 'duplicate': 3, 'concurrent': 3}.get(outcome, 1)
    assert app.project_record(scratch)['pages'] == pages
    assert app.job_key(scratch) not in app.shared_brief_jobs


def test_stale_concurrent_shared_commit_cannot_overwrite_winner(scratch):
    stale = app.project_record(scratch)
    current = app.project_record(scratch)
    current['analysis'].update(design_brief='并发窗口已保存', shared_revision='winner-revision')
    app.store(scratch, {'analysis': current['analysis']})
    with pytest.raises(app.HTTPException) as exc:
        app.commit_shared(scratch, stale, stale['analysis'], '迟到的生成结果', None, 'late', preserve_previous=True)
    assert exc.value.status_code == 409
    saved = app.project_record(scratch)['analysis']
    assert saved['design_brief'] == '并发窗口已保存'
    assert 'previous_design_brief' not in saved


@pytest.mark.parametrize('change', ['legacy', 'shared', 'page', 'approval', 'reverted'])
def test_reject_stale_proposal(scratch, change, tmp_path, monkeypatch):
    project = app.project_record(scratch)
    page = project['pages'][0]
    page['document'] = '初稿'
    designs = [{'id': 'same', 'page_id': page['id']}]
    app.store(scratch, {'pages': [page], 'artifacts': designs})

    def approve():
        revision = app.brief_revision(page, project['analysis']['design_brief'])
        app.approve_artifact(scratch, 'same', app.ApprovalInput(brief_revision=revision))
        return app.project_record(scratch)['artifacts']

    designs = approve()
    plan = {'token': 'token', 'designs': ['same']}
    if change != 'legacy':
        plan['basis'] = app.proposal_basis(project, designs)
    if change == 'shared':
        project['analysis']['design_brief'] = '新方向'
    if change == 'page':
        page['document'] = '改稿'
    app.store(scratch, {'pages': [page], 'analysis': project['analysis']})
    if change == 'reverted':
        for text in ['改稿', '初稿']:
            app.update_page(scratch, page['id'], {'document': text})
        project = app.project_record(scratch)
    elif change != 'legacy':
        designs = approve()
    path = tmp_path / 'plan.json'
    path.write_text(json.dumps(plan))
    monkeypatch.setattr(app, 'implementation_plan_file', lambda _: path)
    monkeypatch.setattr(app, 'implementation_project', lambda _: (project, tmp_path, designs))
    with pytest.raises(app.HTTPException) as exc:
        app.logged_apply(scratch, app.ApplyImplementationInput(token='token'), None)
    assert exc.value.status_code == 409


def test_docs_controls_and_versions():
    static = Path(__file__).parents[1] / 'frontloom/static'
    html = (static / 'index.html').read_text()
    assert html.index('id="specTask"') < html.index('id="briefsSharedPanel"') < html.index('id="briefsPagePanel"')
    assert html.count('id="draftSharedDesignBrief"') == 1
    assert html.count('id="draftMissingPageBriefs"') == 1
    assert html.count('id="regenerateAllPageBriefs"') == 1
    assert html.count('id="approveAllPageBriefs"') == 1
    assert html.count('id="regenerateAllDesigns"') == 1
    assert html.index('id="draftSharedDesignBrief"') < html.index('spec-refinement')
    assert html.count('id="applyImplementation"') == 1
    assert html.count('id="deployImplementation"') == 1
    assert html.count('id="implementationDeployStatus"') == 1
    assert '>写入项目源码…</button>' in html
    assert '>确认应用…</button>' not in html
    resources = [file for file in static.rglob('*') if file.is_file() and file.suffix in {'.html', '.js', '.css'}]
    versions = set()
    for file in resources:
        versions.update(re.findall(r'\?v=(\w+)', file.read_text()))
    assert versions == {'137'}
    assert 'src="/static/app.js?v=137"' in html
    assert "'./workspace.js?v=137'" in (static / 'app.js').read_text()
    workspace = (static / 'workspace.js').read_text()
    assert workspace.count("'./delivery.js?v=137'") == 2
    assert html.count('id="openDeployment"') == 1
    assert html.count('>部署并刷新</button>') == 1
    assert 'deploymentDiagnostics' not in html
    assert html.count('id="batchDesign"') == 1 and html.count('id="regenerateAllDesigns"') == 1 and 'id="arrangeImages"' not in html
    design_script = (static / 'design.js').read_text()
    assert "regenerate_all: regenerateAll" in design_script
    assert "旧版本会保留" in design_script
    briefs_script = (static / 'briefs.js').read_text()
    assert "expected_document: expected" in briefs_script
    subprocess.run(['node', str(Path(__file__).with_name('design-batch-queue.cjs'))], check=True, timeout=10)
    assert '#designQueueTargets:empty { display: none; }' in (static / 'style.css').read_text()
    assert html.count('id="returnToDraft"') == 1
    assert html.count('id="batchDirection"') == 1
    assert 'id="inventoryStepProject"' in html
    assert not re.search(r'^\+', (static / 'style.css').read_text(), re.M)


def test_compatibility_protections_remain_in_the_redesigned_workspace():
    static = Path(__file__).parents[1] / 'frontloom/static'
    inventory = (static / 'inventory.js').read_text()
    briefs = (static / 'briefs.js').read_text()
    delivery = (static / 'delivery.js').read_text()
    assert 'new AbortController()' in inventory
    assert '批量保存选择超时' in inventory
    assert 'briefsSelectionError' in inventory
    assert 'specMutexReason()' in briefs
    assert 'confirmBriefGeneration({' in briefs
    assert 'draftBlock(page' in briefs
    assert "implementationCondition('implementationDeployStatus'" in delivery
    assert re.search(r'@media\s*\(max-width:\s*620px\).*?button\.primary,\s*a\.primary\s*\{\s*min-height:\s*44px', (static / 'style.css').read_text(), re.S)


def test_document_interactions():
    subprocess.run(['node', str(Path(__file__).with_name('document-flow.cjs'))], check=True, timeout=10)
    subprocess.run(['node', str(Path(__file__).with_name('brief-regenerate.cjs'))], check=True, timeout=10)
