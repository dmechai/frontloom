import asyncio
import json
import os
from pathlib import Path

import pytest

from frontloom import app, job_history, project_repository, project_storage


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app.settings, 'allowed_project_roots', str(tmp_path))
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    monkeypatch.setattr(app, 'page_brief_jobs', {})
    return app.create_scratch_project(app.ScratchProjectInput(title='目录', purpose='浏览与查找'))['id']


def snapshot(root):
    return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in root.rglob('*') if p.is_file()}


def test_parallel_briefs_and_restore(project):
    from concurrent.futures import ThreadPoolExecutor
    data = app.project_record(project)
    pages = [dict(data['pages'][0], id=i, document='初稿', previous_document=None) for i in ('a', 'b')]
    app.store(project, {'pages': pages})
    data = app.project_record(project)
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(lambda p: app.commit_document(project, data, p, p['id'], p['id']), data['pages']))
    assert [(p['document'], p['previous_document']) for p in app.project_record(project)['pages']] == [('a','初稿'), ('b','初稿')]
    second = app.update_page(project, 'a', {'document':'新稿'})
    assert second['previous_document'] == 'a'
    restored = app.update_page(project, 'a', {'document':second['previous_document'], 'expected_document':'新稿'})
    assert restored['document'] == 'a' and restored['previous_document'] == '新稿'


def test_protected_history(project):
    rows = [dict(id=f'{i:010x}', filename=f'{i:010x}.png', page_id='a') for i in range(6)]
    rows[0]['approved'] = True
    rows.append(dict(rows[1], page_id='b'))
    path = app.implementation_plan_file(project)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({'designs':[rows[2]['id']]}))
    data = {'artifacts':rows}
    assert app.retire_artifacts(project, data, ['a']) == [rows[3]]
    assert data['artifacts'] == rows[:3] + rows[4:]


def test_log_quota(tmp_path, monkeypatch):
    from frontloom import run_logs
    monkeypatch.setenv('FRONTLOOM_RUN_LOG_MAX_BYTES', '512')
    for i in range(30):
        run_logs.append(tmp_path, {'index': i})
    files = list(tmp_path.glob('run-*.jsonl'))
    assert sum(p.stat().st_size for p in files) <= 512
    assert max(json.loads(line)['index'] for p in files for line in p.read_text().splitlines()) == 29


def test_brief_context():
    from frontloom.brief_material import page_excerpts
    rows = [dict(path=n, sha256=d, content='x'*30000, primary=n=='page.js') for n,d in
            [('page.js','a'), ('style.css','b'), ('other.js','c'), ('copy.js','c')]]
    result = page_excerpts(rows)
    assert result[:2] == rows[:2]
    assert sum(len(r.get('content','')) for r in result[2:]) == 1200


def test_page_job_restart(project, tmp_path, monkeypatch):
    page = app.project_record(project)['pages'][0]
    pid = page['id']
    plan = app.implementation_plan_file(project)
    path = job_history.page_file(plan, pid)
    assert not app.get_project(project)['brief_jobs']
    job_history.save(path, 'old', 'running')
    before = snapshot(tmp_path)
    assert app.get_project(project)['brief_jobs'][pid]['status'] == 'interrupted'
    with pytest.raises(app.HTTPException, match='重启.*继续起草'):
        asyncio.run(app.page_brief_status(project, pid, 'missing'))
    with pytest.raises(app.HTTPException, match='重启.*继续起草'):
        asyncio.run(app.page_brief_status(project, pid, 'old'))
    assert snapshot(tmp_path) == before

    async def create(*args):
        return app.commit_document(project, app.project_record(project), page, pid, '已保存')
    monkeypatch.setattr(app, 'make_document', create)
    asyncio.run(app.start_page_brief(project, pid, None))
    app.page_brief_jobs.clear()
    job = app.get_project(project)['brief_jobs'][pid]
    assert job['status'] == 'ready'
    assert asyncio.run(app.page_brief_status(project, pid, job['id']))['document'] == '已保存'
    token = app.browser_session.set('other')
    try:
        assert not app.get_project(project)['brief_jobs']
    finally:
        app.browser_session.reset(token)


@pytest.mark.parametrize('state', ['failed','cancelled','running','writing','complete','partial_failure',None])
def test_recover_code_read_only(project, tmp_path, state):
    plan = app.implementation_plan_file(project)
    def status():
        return asyncio.run(app.implementation_job_status(project))
    assert status()['status'] == 'idle'
    project_storage.atomic_text(plan, json.dumps(dict(task_id='old', token='v', files={'a':{}}, coverage=[], diff='diff', validation={'ok':True})))
    record = job_history.code_file(plan)
    job_history.save(record, 'new', state)
    before = snapshot(tmp_path)
    assert status()['status'] == {'running':'interrupted','writing':'write_interrupted',None:'interrupted'}.get(state,state)
    assert before == snapshot(tmp_path)
    job_history.save(record, 'old', 'running')
    assert status()['proposal']['diff'] == 'diff'
    project_storage.atomic_text(plan, json.dumps(dict(task_id='old', token='v', files={'a':{}})))
    assert status()['status'] == 'legacy_plan'


def test_recover_code_verifies_basis_and_detects_staleness_without_writing_disk(tmp_path, monkeypatch):
    from hashlib import sha256

    source = tmp_path / 'site'
    source.mkdir()
    index_html = source / 'index.html'
    index_html.write_text('<main>Initial</main>\n', encoding='utf-8')
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app.settings, 'allowed_project_roots', str(tmp_path))
    monkeypatch.setattr(app.settings, 'writable_project_roots', str(tmp_path))
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    monkeypatch.setattr(app, 'source_checks', {})

    pid = app.add_project(app.ProjectInput(path=str(source), writable=True))['id']
    page_id = 'p1'
    page = {
        'id': page_id, 'title': '首页', 'path': '/', 'selected': True,
        'document': '# 首页简报', 'document_version': 'dv1',
    }
    analysis = {'scope': 'selected', 'design_brief': '统一浅色卡片', 'shared_revision': 'sr1'}
    artifact = {
        'id': 'art1', 'page_id': page_id, 'filename': 'art1.png', 'approved': True,
        'reviewed_revision': app.brief_revision(page, analysis['design_brief']),
        'approval_version': 'av1',
    }
    app.store(pid, {'pages': [page], 'artifacts': [artifact], 'analysis': analysis})

    project = app.project_record(pid)
    source_version = app.checked_source(pid, source)[1]
    before_hash = sha256(index_html.read_bytes()).hexdigest()
    basis_summary = app.proposal_basis_summary(project, [artifact], source_version, source)
    plan_path = app.implementation_plan_file(pid)
    plan_path.parent.mkdir(parents=True, exist_ok=True)
    record_path = job_history.code_file(plan_path)

    base_plan = {
        'task_id': 'task-1',
        'token': 'tok-1',
        'diff': '--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n-<main>Initial</main>\n+<main>Updated</main>',
        'validation': {'checked': ['index.html'], 'skipped': []},
        'coverage': [{'page_id': page_id, 'title': '首页', 'files': 'index.html'}],
        'basis': basis_summary['basis'],
        'basis_summary': basis_summary,
        'source_version': source_version,
        'designs': ['art1'],
        'files': {'index.html': {'before': before_hash, 'after': '<main>Updated</main>\n'}},
    }
    project_storage.atomic_text(plan_path, json.dumps(base_plan))
    job_history.save(record_path, 'task-1', 'ready')

    # 1. 有效 v106 方案恢复：校验放行且只读不写盘
    before_fs = snapshot(tmp_path)
    recovered = asyncio.run(app.implementation_job_status(pid))
    assert recovered['status'] == 'ready'
    assert recovered['proposal']['verification'] == {'valid': True, 'reason': None}
    assert recovered['proposal']['basis']['page_ids'] == [page_id]
    assert recovered['proposal']['basis']['designs'] == ['art1']
    assert recovered['proposal']['basis']['source_version'] == source_version
    assert snapshot(tmp_path) == before_fs

    # 2. 兼容 v105 旧落盘（无 basis_summary，仅有 basis/designs/source_version/files）：仍可核验放行且不写盘
    v105_plan = {k: v for k, v in base_plan.items() if k != 'basis_summary'}
    project_storage.atomic_text(plan_path, json.dumps(v105_plan))
    before_fs = snapshot(tmp_path)
    recovered_v105 = asyncio.run(app.implementation_job_status(pid))
    assert recovered_v105['proposal']['verification'] == {'valid': True, 'reason': None}
    assert recovered_v105['proposal']['basis']['pages'][0]['artifact_id'] == 'art1'
    assert snapshot(tmp_path) == before_fs

    # 恢复完整 plan 以便测试各类过期场景
    project_storage.atomic_text(plan_path, json.dumps(base_plan))

    # 3. 源码变化 -> 拦截 (reason=source) 且不写盘
    index_html.write_text('<main>Edited externally</main>\n', encoding='utf-8')
    before_fs = snapshot(tmp_path)
    stale_source = asyncio.run(app.implementation_job_status(pid))
    assert stale_source['proposal']['verification'] == {'valid': False, 'reason': 'source'}
    assert snapshot(tmp_path) == before_fs
    index_html.write_text('<main>Initial</main>\n', encoding='utf-8')
    app.source_checks.clear()

    # 4. 页面范围变化 -> 拦截 (reason=scope) 且不写盘
    page_b = {'id': 'p2', 'title': '详情', 'path': '/detail', 'selected': True, 'document': '# 详情'}
    app.store(pid, {'pages': [page, page_b]})
    before_fs = snapshot(tmp_path)
    stale_scope = asyncio.run(app.implementation_job_status(pid))
    assert stale_scope['proposal']['verification'] == {'valid': False, 'reason': 'scope'}
    assert snapshot(tmp_path) == before_fs
    app.store(pid, {'pages': [page]})

    # 5. 页面简报或共享方向变化 -> 拦截 (reason=designs) 且不写盘
    app.store(pid, {'analysis': analysis | {'design_brief': '改为深色主题', 'shared_revision': 'sr2'}})
    before_fs = snapshot(tmp_path)
    stale_shared = asyncio.run(app.implementation_job_status(pid))
    assert stale_shared['proposal']['verification'] == {'valid': False, 'reason': 'designs'}
    assert snapshot(tmp_path) == before_fs
    app.store(pid, {'analysis': analysis})

    # 6. 批准稿更换 -> 拦截 (reason=designs) 且不写盘
    new_artifact = dict(artifact, id='art2', approval_version='av2')
    app.store(pid, {'artifacts': [artifact | {'approved': False}, new_artifact]})
    before_fs = snapshot(tmp_path)
    stale_design = asyncio.run(app.implementation_job_status(pid))
    assert stale_design['proposal']['verification'] == {'valid': False, 'reason': 'designs'}
    assert snapshot(tmp_path) == before_fs
    app.store(pid, {'artifacts': [artifact]})

    # 7. 缺少 basis 的历史方案 -> 拦截 (reason=unverified) 且不写盘
    legacy_unverified = {k: v for k, v in base_plan.items() if k not in ('basis', 'basis_summary')}
    project_storage.atomic_text(plan_path, json.dumps(legacy_unverified))
    before_fs = snapshot(tmp_path)
    unverified = asyncio.run(app.implementation_job_status(pid))
    assert unverified['proposal']['verification'] == {'valid': False, 'reason': 'unverified'}
    assert snapshot(tmp_path) == before_fs


def test_refresh_reuse_and_same_timestamp(project, tmp_path, monkeypatch):
    source = tmp_path / 'site'
    source.mkdir()
    file = source / 'index.html'
    file.write_text('old')
    app.store(project, {'source_mode':'server','path':str(source)})
    calls = []
    def fingerprint(root):
        assert not project_storage.write_lock()._is_owned()
        calls.append(root)
        return app.source_tree_fingerprint(root)
    monkeypatch.setattr(project_repository, 'source_tree_fingerprint', fingerprint)
    def save(refresh=False):
        revision = app.project_record(project)['analysis'].get('shared_revision','')
        app.save_design_brief(project, app.DesignBriefUpdate(expected_revision=revision, design_brief='方向', refresh_source=refresh))
    save()
    save()
    assert len(calls) == 1
    ts = file.stat().st_mtime_ns
    file.write_text('new')
    os.utime(file, ns=(ts,ts))
    with pytest.raises(app.HTTPException, match='刷新源码依据'):
        save()
    assert app.get_project(project)['analysis']['design_brief_stale']
    save(True)
    assert not app.get_project(project)['analysis']['design_brief_stale']
    app.verify_generation(project, app.project_record(project))
    assert len(calls) == 2


def test_reanalysis_review_and_conflict(project):
    record = app.project_record(project)
    page = record['pages'][0]
    pid = page['id']
    page.update(document='保留',source_fingerprint='v1')
    record['analysis'].update(design_brief='规则',scope_version='s')
    artifact = dict(id='x', page_id=pid, approved=True, reviewed_revision=app.brief_revision(page, '规则'))
    app.store(project, record | {'artifacts':[artifact]})
    async def analyze():
        app.publish_analysis(project,'s',pid,dict(source_fingerprint='v2',confidence='high'))
    asyncio.run(analyze())
    updated = app.project_record(project)
    assert updated['artifacts'] == [artifact] and not app.review_is_current(updated,artifact)
    assert updated['pages'][0]['document'] == '保留'
    with pytest.raises(app.HTTPException, match='复核'):
        app.approve_artifact(project,'x')
    with pytest.raises(app.HTTPException, match='已更新'):
        app.update_page(project,pid,dict(document='覆盖',expected_document='过期'))
    assert not app.update_page(project,pid,dict(document='保留',expected_document='保留'))['document_stale']


@pytest.mark.parametrize('patch', [dict(selected=False), dict(document_stale=True), dict(document=''),dict(analysis_status='pending')])
def test_image_inputs(patch):
    page = dict(id='p',selected=True,document='正文',analysis_status='ready')
    record = dict(analysis=dict(design_brief='方向',on_demand=True,inventory_confirmed=True),pages=[page,dict(page,id='q')])
    app.check_image_inputs(record,['p','q'])
    page.update(patch)
    for ids in [['p'],['q','p']]:
        with pytest.raises(app.HTTPException):
            app.check_image_inputs(record,ids)
