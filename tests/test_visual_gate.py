import asyncio
import io
import json
import subprocess
from pathlib import Path
from hashlib import sha256
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from frontloom import app, generation, job_history, render_gate, visual_gate as gate, visual_repair as repair, write_recovery


def image(color='blue'):
    return gate.png(Image.new('RGB', (32, 32), color))


@pytest.fixture
def site(tmp_path, monkeypatch):
    root = tmp_path / 'site'
    root.mkdir()
    (root / 'index.html').write_text('<main class="home-card">Hello</main>')
    css = root / 'style.css'
    css.write_text('.home-card { width: auto; }')
    changes = {'style.css': dict(before=sha256(css.read_bytes()).hexdigest(), after='.home-card { width: 80%; }')}
    designs = [dict(id='design', page_id='home', filename='design.png')]
    project = dict(path=str(root), writable=True, pages=[dict(id='home', title='首页', path='/', selected=True)],
                   artifacts=designs)
    key = tmp_path / 'data/projects/demo/implementation.json'
    key.parent.mkdir(parents=True)
    Image.new('RGB', (32, 32), 'blue').save(key.parent / 'design.png')
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app, 'workspace_data', lambda: tmp_path / 'data')
    monkeypatch.setattr(app, 'project_record', lambda pid: project)
    monkeypatch.setattr(app, 'project_path', lambda pid: root)
    monkeypatch.setattr(app, 'writable_root', lambda root: True)
    monkeypatch.setattr(app, 'implementation_plan_file', lambda pid: key)
    monkeypatch.setattr(app, 'implementation_project', lambda *a, **kw: (project, root, designs))
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    monkeypatch.setattr(app, 'store', lambda pid, data: project.update(data))
    monkeypatch.setattr(gate.secrets, 'randbelow', lambda _: 123456)
    monkeypatch.setattr(app, 'channel', lambda *a: ('test',))
    monkeypatch.setattr(app, 'verify_proposal_status', lambda *args: ({'valid': True}, None))

    def checker(files, entries, **kwargs):
        assert kwargs['capture'] and entries == ['index.html']
        return dict(status='passed', checked=[dict(entry=e, viewport=dict(width=w), png=image('red'),
            regions=1, controls=1, primary={}, bodyTextLength=5, pageWidth=w, pageErrors=[])
            for e in entries for w, _ in render_gate.RENDERED_VIEWPORTS], issues=[])

    monkeypatch.setattr(render_gate, 'check_files', checker)
    coverage = [dict(page_id='home', files='style.css')]
    return ('demo', key, root, project, designs, {'home': image()}, changes, coverage, ('test',), {}, lambda _: None)


def response(*codes):
    return json.dumps(dict(challenge='123456', issues=[dict(code=c, width=1440) for c in codes]))


def proposal(site, files, report):
    _, key, _, project, designs, _, _, coverage, *_ = site
    plan = dict(token='token', task_id='batch', files=files, coverage=coverage, basis=app.proposal_basis(project, designs),
                page_ids=['home'], designs=['design'], render_check=report)
    key.write_text(json.dumps(plan))
    job_history.save(job_history.code_file(key), 'batch', 'ready')


@pytest.mark.parametrize('code,status', [(None, 'passed'), ('swapped', 'review'), ('missing_core', 'design'),
    ('distorted', 'design'), ('structure', 'review'), ('hierarchy', 'review'), ('overlap', 'layout'),
    ('weight', 'minor'), ('state', 'unverified'), ('bad_code', 'unverified')])
def test_five_outcomes_and_enforcement(site, monkeypatch, code, status):
    chat = AsyncMock(return_value=response(code) if code else response())
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site, auto=False))
    assert report['status'] == status and report['rounds'] == 0
    assert chat.await_count == 1 and len(chat.await_args.kwargs['images']) == 4
    proposal(site, files, report)
    css = site[2] / 'style.css'
    if status not in ('minor', 'review', 'passed'):
        for version in [None, 'old']:
            with pytest.raises(HTTPException) as err:
                app.logged_apply('demo', app.ApplyImplementationInput(token='token', accept_minor_version=version), None)
            assert err.value.status_code == 409 and css.read_text() == '.home-card { width: auto; }'
    if status == 'review':
        with pytest.raises(HTTPException) as err:
            app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
        assert err.value.status_code == 409 and css.read_text() == '.home-card { width: auto; }'
    if status in ('minor', 'review', 'passed'):
        receipt = app.logged_apply('demo', app.ApplyImplementationInput(token='token',
            accept_minor_version=report['version'] if status == 'review' else None), None)
        assert receipt['source_state'] == 'written' and css.read_text() == files['style.css']['after']
        gate.authorize_release('demo', site[3], site[2])
        css.write_text('external')
        with pytest.raises(HTTPException):
            gate.authorize_release('demo', site[3], site[2])
        with pytest.raises(HTTPException):
            write_recovery.restore_source('demo', 'batch')
        assert css.read_text() == 'external'
        css.write_text(files['style.css']['after'])
        assert write_recovery.restore_source('demo', 'batch')['preview_state'] == 'unchanged'
        assert css.read_text() == '.home-card { width: auto; }'


@pytest.mark.parametrize('error', [TimeoutError(), HTTPException(502, 'secret raw error'),
                                   '{"challenge":"wrong","issues":[]}', 'unsupported vision'])
def test_model_failure_is_not_design(site, monkeypatch, error):
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(side_effect=[error]))
    _, report = asyncio.run(repair.check(*site))
    assert report['status'] == 'unverified' and report['rounds'] == 0
    assert 'secret' not in str(report) and '502' not in str(report['pages'][0]['issues'])


RULE = json.dumps([dict(page_id='home', file='style.css', selector='.home-card', properties={'width': '100%'})])


@pytest.mark.parametrize('answers,rounds,accepted,status', [
    ([response('weight')], 0, 0, 'minor'),
    ([response('swapped'), RULE, response('swapped')], 1, 0, 'review'),
    ([response('swapped'), RULE, response('overlap')], 1, 0, 'review'),
    ([response('swapped'), RULE.replace('style.css', 'app.js')], 1, 0, 'review'),
    ([response('swapped'), RULE.replace('100%', '0')], 1, 0, 'review'),
    ([response('swapped', 'structure'), RULE, response('structure'), RULE, response()], 2, 2, 'passed'),
    ([response('swapped', 'structure', 'hierarchy'), RULE, response('structure', 'hierarchy'), RULE,
      response('hierarchy')], 2, 2, 'review')])
def test_batch_budget(site, monkeypatch, answers, rounds, accepted, status):
    chat = AsyncMock(side_effect=answers)
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site))
    if rounds == 2:
        assert [(r['added'], r['resolved'], r['remaining']) for r in report['history']] == [
            (0, 1, n) for n in ([1, 0] if status == 'passed' else [2, 1])]
    assert report['rounds'] == rounds and report['status'] == status and chat.await_count == len(answers)
    assert files['style.css']['after'].count('100%') == accepted
    assert (site[2] / 'style.css').read_text() == '.home-card { width: auto; }'


def test_jobs_reports_drive_writeback_ui(site, monkeypatch, tmp_path):
    reports = {}
    for code in (None, 'overlap', 'swapped', 'weight', 'bad_code'):
        monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(return_value=response(code) if code else response()))
        files, report = asyncio.run(repair.check(*site, auto=False))
        proposal(site, files, report)
        path = site[1]
        data = json.loads(path.read_text())
        path.write_text(json.dumps(dict(data, diff='--- a/style.css', validation={'checked': ['style.css']})))
        snapshot = path.stat().st_mtime_ns, path.read_bytes()
        job = asyncio.run(app.implementation_job_status('demo'))
        assert snapshot == (path.stat().st_mtime_ns, path.read_bytes())
        reports[report['status']] = job['proposal']['render_check']
    assert set(reports) == {'passed', 'layout', 'review', 'minor', 'unverified'}
    fixture = tmp_path / 'reports.json'
    fixture.write_text(json.dumps(reports))
    subprocess.run(['node', str(Path(__file__).with_name('implementation-polling.cjs')), str(fixture)], check=True, timeout=15)


def test_shared_regression_rejects_improved_target():
    def report(a, b):
        return dict(pages=[dict(page_id=i, issues=v, **gate.outcome(v)) for i, v in [('home', a), ('other', b)]])
    assert not repair.improved(report([gate.issue('swapped')], []), report([], [gate.issue('narrow_primary')]), {'home'})


@pytest.mark.parametrize('enabled,used', [(False, 0), (True, 2), (True, None)])
def test_page_retry_cannot_bypass_batch_switch_or_limit(site, monkeypatch, enabled, used):
    chat = AsyncMock(return_value=response('swapped'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site, auto=False))
    proposal(site, files, dict(report, auto_repair=enabled, correction_requests_used=used))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(app.repair_page('demo', None, app.PageRepairInput(token='token', page_id='home')))
    assert exc.value.status_code == 409 and chat.await_count == 1


def test_resumed_page_and_visual_corrections_share_two_requests(site, monkeypatch):
    path = site[1].parent / 'batch.json'
    pages = [dict(id='other', title='其他页面'), dict(id='home', title='首页')]
    first = generation.Batch(path, site[1], app.ImplementationPlanInput())
    first.begin(pages, 'same-basis')
    assert first.reserve_correction()
    first.lock.close()
    resumed = generation.Batch(path, site[1], app.ImplementationPlanInput(previous_batch=first.id))
    token = generation.current.set(resumed)
    try:
        resumed.begin(pages, 'same-basis')
        calls = []

        async def chat(*args, **kw):
            calls.append(generation.correcting.get())
            if calls[-1]:
                assert resumed.data['pages'][1]['state'] == 'sending'
                return RULE
            return response('swapped', 'structure') if len(calls) == 1 else response('structure')

        monkeypatch.setattr(app, 'chat_with_channel', chat)
        _, report = asyncio.run(repair.check(*site, reserve_correction=resumed.reserve_correction))
        assert calls == [False, True, False]
        assert report['rounds'] == 1 and report['status'] == 'review'
        assert generation.status(path, site[1])['correction_requests_remaining'] == 0
        assert not resumed.reserve_correction()
    finally:
        generation.current.reset(token)
        resumed.lock.close()


def test_unknown_visual_correction_stops(site, monkeypatch):
    chat = AsyncMock(side_effect=[response('swapped'), TimeoutError()])
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    _, report = asyncio.run(repair.check(*site))
    assert report['correction_unknown'] and report['status'] == 'unverified'
    assert chat.await_count == 2


def test_retry_progress_images_and_stop(site, monkeypatch):
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(side_effect=[response('swapped'), RULE, response()]))
    files, report = asyncio.run(repair.check(*site, reserve_correction=lambda: False))
    report['rounds'] = 2
    proposal(site, files, report)
    key = site[1]
    before = (key.stat().st_mtime_ns, key.read_bytes())
    refs = report['pages'][0]['images']
    for ref in [refs['approved'], refs['before']['390'], refs['current']['1440']]:
        assert gate.image_response(key, report['version'], ref).media_type == 'image/png'
        with pytest.raises(HTTPException):
            gate.image_response(key.parent, report['version'], ref)
    assert before == (key.stat().st_mtime_ns, key.read_bytes())

    async def run():
        await app.repair_page('demo', None, app.PageRepairInput(token='token', page_id='home'))
        job = app.implementation_jobs[app.implementation_job_key('demo')]
        result = await job
        checked = result['proposal']['render_check']
        assert checked['rounds'] == 2 and checked['status'] == 'passed'
        assert result['proposal']['token'] != 'token'
        await app.cancel_implementation_job('demo')
        with pytest.raises(HTTPException):
            app.logged_apply('demo', app.ApplyImplementationInput(token=result['proposal']['token']), None)
    asyncio.run(run())


@pytest.mark.parametrize('manual', [False, True])
@pytest.mark.parametrize('count', [300, 850])
def test_large_repair_relay_and_lossless_write(site, monkeypatch, manual, count):
    # 覆盖旧阈值两侧的单行文件；首尾和无关区也有同类宽度声明。
    _, key, root, _, _, _, changes, coverage, *_ = site
    css_noise = ''.join(f'.unrelated{i}{{width:87%}}' for i in range(count))
    html_noise = ''.join(f'<i class="unrelated{i}">保留</i>' for i in range(count))
    # 首行保留文件头，正文压成单行，避免盘点器按构建产物排除。
    css = ('/* site */\n.headMarker{width:10%}' + css_noise + '@media(max-width:500px){.invoice-pane{width:16%}}'
           + css_noise + '.tailMarker{width:5%}')
    html = ('<!doctype html>\n<html><head></head><body id="headMarker">' + html_noise + '<main class="invoice-pane">内容</main>'
            + html_noise + '<div id="tailMarker"></div></body></html>')
    for name, text in [('style.css', css), ('index.html', html)]:
        assert (len(text) < 24000) == (count == 300)
        original = text.replace('保留', '原文').replace('16%', '80%').encode()
        (root / name).write_bytes(original)
        changes[name] = dict(before=sha256(original).hexdigest(), after=text)
    coverage[0]['files'] = 'style.css, index.html'
    checker = render_gate.check_files

    def inspect(files, entries, **kwargs):
        result = checker(files, entries, **kwargs)
        if '16%' in files['style.css'] and '100%' not in files['style.css']:
            result['issues'] = [dict(entry='index.html', kind='narrow_primary', viewport=dict(width=390))]
            for row in result['checked']:
                row['repairAnchors'] = ['.invoice-pane' if row['viewport']['width'] == 390 else '.headMarker']
        return result

    requests = []
    async def relay(url, headers, payload, protocol):
        requests.append(payload)
        rules = [dict(page_id='home', file=name, selector='.invoice-pane', properties={'width': '100%'})
                 for name in changes]
        answer = json.dumps(rules) if len(requests) == 1 else response()
        return httpx.Response(200, extensions={'frontloom_streamed_text': answer})

    channel = ('https://fixture.invalid', 'fixture', 'fixture', 'openai')
    monkeypatch.setattr(app, 'channel', lambda *a: channel)
    monkeypatch.setattr(app, 'relay_chat_with_retries', relay)
    monkeypatch.setattr(render_gate, 'check_files', inspect)
    files, report = asyncio.run(repair.check(*site[:8], channel, *site[9:], reserve_correction=lambda: not manual))
    proposal(site, files, report)
    if manual:
        assert not requests and report['status'] == 'layout'

        async def retry():
            await app.repair_page('demo', None, app.PageRepairInput(token='token', page_id='home'))
            await app.implementation_jobs[app.implementation_job_key('demo')]
        asyncio.run(retry())
    assert len(requests) == 2
    wire = requests[0]['messages'][-1]['content'][0]['text']
    data = json.loads(wire)
    assert set(data['sources']) == set(changes)
    for parts in data['sources'].values():
        assert len(json.dumps(parts, ensure_ascii=False).encode()) <= 1800
        assert 'invoice-pane' in str(parts)
    assert '16%' in wire and '@media' in wire
    assert not any(marker in wire for marker in ('unrelated', 'headMarker', 'tailMarker', '保留'))
    plan = json.loads(key.read_text())
    assert plan['render_check']['status'] == 'passed'
    assert plan['render_check']['rounds'] == int(not manual)
    app.logged_apply('demo', app.ApplyImplementationInput(token=plan['token']), None)
    addition = '\n.invoice-pane { width: 100%; }\n'
    assert (root / 'style.css').read_bytes() == (css + addition).encode()
    assert (root / 'index.html').read_bytes() == html.replace('</head>', '<style>' + addition + '</style></head>').encode()
    assert changes['style.css']['after'] == css and changes['index.html']['after'] == html


def test_shared_repair_slices_do_not_authorize_another_page():
    files = {'shared.css': dict(after='.leftPane{width:16%}.rightPane{width:16%}' * 500)}
    targets = {pid: dict(entry=pid + '.html', issues=[gate.issue('narrow_primary', 390)],
                         geometry={'390': dict(anchors=['.' + pid + 'Pane'])}) for pid in ('left', 'right')}
    sources, visible = repair.repair_context.excerpts(files, {p: list(files) for p in targets}, targets)
    assert len(json.dumps(sources['shared.css']).encode()) <= 1800
    assert visible['left']['shared.css'] == {'.leftPane'}
    with pytest.raises(ValueError):
        repair.apply_rules(files, visible, targets, [dict(page_id='left', file='shared.css',
            selector='.rightPane', properties={'width': '100%'})], False)


def test_workspace_repair_filters_stage_breakpoint_and_caps_serialized_bytes():
    text = ('.other{width:16%}' * 900 + '@media(min-width:900px){.target{width:87%}}'
            + 'body[data-workspace-stage="design"] .target{width:55%}'
            + ''.join(f'.target .part{i}{{width:16%;font-family:"{"汉" * 65}"}}' for i in range(100)))
    page = dict(entry='index.html#inventory', issues=[gate.issue('narrow_primary', 390)],
                geometry={'390': dict(anchors=['.target'])})
    files = {'style.css': dict(after=text)}
    sources, visible = repair.repair_context.excerpts(files, {'p': list(files)}, {'p': page})
    wire = json.dumps(sources['style.css'], ensure_ascii=False)
    assert 1200 < len(wire.encode()) <= 1800 and '.target' in wire
    assert not any(marker in wire for marker in ('.other', '87%', '55%'))
    result = repair.apply_rules(files, visible, {'p': page}, [dict(page_id='p', file='style.css',
        selector='.target', properties={'width': '100%'})], True)
    assert result['style.css']['after'].startswith(text + '\nbody[data-workspace-stage="inventory"]')
    many = {f'{i}.css': files['style.css'] for i in range(10)}
    with pytest.raises(ValueError):
        repair.repair_context.excerpts(many, {'p': list(many)}, {'p': page})


def test_unrelated_large_file_never_falls_back_to_full_source(site, monkeypatch):
    site[6]['style.css']['after'] = '.irrelevant{color:red}' * 800
    chat = AsyncMock(return_value=response('swapped'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site))
    assert chat.await_count == 1 and files == site[6]
    assert report['status'] == 'review' and 'irrelevant' not in report['stop_reason']


def test_running_stop_ignores_late_result(site, monkeypatch):
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(return_value=response('swapped')))
    files, report = asyncio.run(repair.check(*site, reserve_correction=lambda: False))
    proposal(site, files, report)
    started = asyncio.Event()

    async def late(*a, **kw):
        started.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            return files, dict(report, status='passed')
    monkeypatch.setattr(repair, 'check', late)

    async def run():
        await app.repair_page('demo', None, app.PageRepairInput(token='token', page_id='home'))
        await asyncio.wait_for(started.wait(), 2)
        await app.cancel_implementation_job('demo')
        assert job_history.recover_code(site[1])['status'] == 'cancelled'
        assert 'write_receipt' not in site[3]
    asyncio.run(run())


def test_upload_never_renders(monkeypatch):
    monkeypatch.setattr(render_gate, 'check_files', lambda *a, **kw: pytest.fail('上传禁止调用浏览器'))
    with TestClient(app.app) as client:
        data = client.post('/api/projects/inspect-upload', content='<script>throw 1</script>',
                           headers={'x-frontloom-filename': 'x.html'}).json()
    assert data['render_verified'] is False and data['render_check']['status'] == 'unverified'


@pytest.mark.parametrize('restore_first', [False, True])
def test_complete_preview_rechecks_final_assets_without_owner_gate(site, monkeypatch, tmp_path, restore_first):
    _, key, root, project, designs, images, _, coverage, channel, progress, validate = site
    preview = gate.preview
    project['pages'].extend(dict(id=s, title=s, path='/#' + s) for s in gate.STAGES)
    monkeypatch.setattr(preview, 'SOURCE', root)
    monkeypatch.setattr(preview, 'PUBLISH', tmp_path / 'preview')
    preview.PUBLISH.mkdir()
    monkeypatch.setattr(preview, 'workspace_key', lambda: 'a' * 64)
    monkeypatch.setattr(preview, 'owner', lambda *a: False)
    monkeypatch.setattr(preview, 'configured', lambda: True)
    monkeypatch.setattr(app.settings, 'deployment_projects', f'{root}=frontloom-8795')
    folder = root / preview.PREFIX
    folder.mkdir(parents=True)
    for name in preview.ASSETS:
        (folder / name).write_bytes((preview.STATIC / name).read_bytes())
    path = preview.PREFIX + 'style.css'
    old = (root / path).read_bytes()
    changes = {path: dict(before=sha256(old).hexdigest(), after=old.decode() + '\n/* approved */')}
    coverage[0]['files'] = path
    seen = []

    def render(files, entries, **options):
        assert options['workspace'] and options['capture'] and len(entries) == 7
        seen.append(files['index.html'])
        return dict(status='passed', checked=[dict(entry=e, viewport=dict(width=w), png=image('red'),
            regions=1, controls=1, primary={}, bodyTextLength=5, pageWidth=w, pageErrors=[])
            for e in entries for w, _ in render_gate.RENDERED_VIEWPORTS], issues=[])

    monkeypatch.setattr(render_gate, 'check_files', render)
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(return_value=response()))
    files, report = asyncio.run(repair.check('demo', key, root, project, designs, images, changes,
                                            coverage, channel, progress, validate))
    assert report['status'] == 'passed' and len(report['pages']) == 7
    assert report['proof']['routes']['index.html'] == 'home'
    assert report['proof']['routes']['index.html#setup'] == 'setup'
    proposal(site, files, report)
    receipt = app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    job = app.request_deployment('demo', app.ApplyImplementationInput(token=receipt['deployment_token']))['job']
    assert len(seen) == 3 and job in seen[-1] and preview.active() == job
    state = app.delivery_state('demo')
    assert state['source_state'] == 'written' and state['preview_state'] == 'switched'
    with pytest.raises(HTTPException):
        write_recovery.restore_preview('demo', 'stale')
    if restore_first:
        write_recovery.restore_source('demo', receipt['task_id'])
        state = app.delivery_state('demo')
        assert state['source_state'] == 'restored' and state['preview_state'] == 'switched'
        assert state['active'] == job and state['can_restore_preview'] and not state['can_restore_source']
        assert 'deployment_token' not in project['write_receipt']
    assert write_recovery.restore_preview('demo', job)['active'] is None
    assert (root / path).read_text() == (old.decode() if restore_first else changes[path]['after'])


def test_receipt_failure_rolls_back(site, monkeypatch):
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(return_value=response()))
    files, report = asyncio.run(repair.check(*site))
    proposal(site, files, report)
    def fail(*args):
        raise OSError
    monkeypatch.setattr(app, 'store', fail)
    with pytest.raises(HTTPException):
        app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    assert (site[2] / 'style.css').read_text() == '.home-card { width: auto; }'
    assert 'write_receipt' not in site[3]


def test_static_failure_does_not_spend_a_second_round(site, monkeypatch):
    chat = AsyncMock(side_effect=[response('swapped'), RULE])
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    def reject(_):
        raise HTTPException(422, '安全禁项')
    files, report = asyncio.run(repair.check(*site[:-1], reject))
    assert files == site[6] and report['rounds'] == 1 and chat.await_count == 2
    assert report['status'] == 'review'


@pytest.mark.parametrize('fault', [None, 'missing', 'wrong_size'])
def test_capture_requires_matching_png_at_each_width(monkeypatch, fault):
    files = {'index.html': '<main>Ready</main>'}
    rows = []
    for w, h in render_gate.RENDERED_VIEWPORTS:
        row = dict(entry='index.html', viewport=dict(width=w, height=h), primary={}, regions=[],
                   controls=[], pageErrors=[], bodyTextLength=5, pageWidth=w, horizontalOverflow=False,
                   emptyPage=False, narrowPrimary=False, collapsedElements=[], narrowText=[], blockedControls=[],
                   png=gate.png(Image.new('RGB', (w, h))))
        if w == 1024 and fault == 'missing':
            del row['png']
        if w == 1024 and fault == 'wrong_size':
            row['png'] = rows[0]['png']
        rows.append(row)
    response = httpx.Response(200, json=dict(candidate_sha256=render_gate._canonical_digest(files),
                                             checked=rows, issues=[], status='passed'))
    monkeypatch.setenv('RENDER_CHECK_URL', 'http://render.invalid')
    monkeypatch.setattr(httpx, 'post', lambda *a, **kw: response)
    if fault:
        with pytest.raises(HTTPException) as exc:
            render_gate.check_files(files, list(files), capture=True)
        assert exc.value.status_code == 422
    else:
        assert render_gate.check_files(files, list(files), capture=True)['checked'] == rows


def test_breakpoint_pairs_use_original_and_candidate_at_each_issue_width(site, monkeypatch):
    checker = render_gate.check_files
    widths = (1023, 1024, 1025)

    def capture(files, *args, **kwargs):
        result = checker(files, *args, **kwargs)
        changed = '80%' in files['style.css']
        for row in result['checked']:
            w = row['viewport']['width']
            if w in widths:
                row['png'] = gate.png(Image.new('RGB', (w, 900), 'red' if changed else 'blue'))
                if changed:
                    result['issues'].append(dict(kind='narrow_primary', entry=row['entry'], viewport=row['viewport']))
        return result

    monkeypatch.setattr(render_gate, 'check_files', capture)
    _, report = asyncio.run(repair.check(*site, auto=False))
    refs = report['pages'][0]['images']
    for kind, color in [('before', (0, 0, 255)), ('current', (255, 0, 0))]:
        for w in widths:
            raw = gate.image_response(site[1], report['version'], refs[kind][str(w)]).body
            with Image.open(io.BytesIO(raw)) as shot:
                assert shot.size == (w, 900) and shot.getpixel((0, 0)) == color


def test_service_failure_and_geometry_have_distinct_outcomes(site, monkeypatch):
    def broken(*a, **kw):
        raise HTTPException(503, 'private upstream')
    good = render_gate.check_files
    monkeypatch.setattr(render_gate, 'check_files', broken)
    _, report = asyncio.run(repair.check(*site))
    assert report['status'] == 'unverified' and 'private upstream' not in str(report)
    def narrow(*a, **kw):
        result = good(*a, **kw)
        result['issues'].append(dict(kind='narrow_primary', entry='index.html', viewport=dict(width=1024)))
        return result
    monkeypatch.setattr(render_gate, 'check_files', narrow)
    _, report = asyncio.run(repair.check(*site, auto=False))
    assert report['status'] == 'layout' and report['pages'][0]['issues'][0]['width'] == 1024


def test_no_legacy_or_changed_design_authorization(site, monkeypatch):
    monkeypatch.setattr(app, 'chat_with_channel', AsyncMock(return_value=response()))
    files, report = asyncio.run(repair.check(*site))
    proposal(site, files, report)
    Image.new('RGB', (32, 32), 'green').save(site[1].parent / 'design.png')
    with pytest.raises(HTTPException):
        app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    site[3]['write_receipt'] = {'render_check': {'status': 'passed'}}
    with pytest.raises(HTTPException):
        gate.authorize_release('demo', site[3], site[2])
