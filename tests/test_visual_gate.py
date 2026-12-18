import asyncio
import json
from hashlib import sha256
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from PIL import Image

from frontloom import app, render_gate, visual_gate as gate, visual_repair as repair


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
    project = dict(path=str(root), writable=True, source_mode='server',
                   pages=[dict(id='home', title='首页', path='/', selected=True)], artifacts=designs)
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
    monkeypatch.setattr(app, 'channel', lambda *a: ('test',))
    monkeypatch.setattr(app, 'verify_proposal_status', lambda *args: ({'valid': True}, None))

    def checker(files, entries, **kwargs):
        assert kwargs['capture'] and entries == ['index.html']
        return dict(status='passed', checked=[dict(entry=e, viewport=dict(width=w), png=image('red'),
            regions=1, controls=1, primary={}, bodyTextLength=5, pageWidth=w, pageErrors=[])
            for e in entries for w, _ in render_gate.RENDERED_VIEWPORTS], issues=[])

    monkeypatch.setattr(render_gate, 'check_files', checker)
    coverage = [dict(page_id='home', files='style.css')]
    return ('demo', key, root, project, designs, {'home': image()}, changes, coverage,
            ('test',), {}, lambda _: None)


def save_proposal(site, files, report):
    _, key, _, project, designs, _, _, coverage, *_ = site
    plan = dict(token='token', task_id='batch', files=files, coverage=coverage,
                basis=app.proposal_basis(project, designs), page_ids=['home'], designs=['design'],
                render_check=report)
    key.write_text(json.dumps(plan))


def test_generation_and_write_never_call_visual_model(site, monkeypatch):
    chat = AsyncMock(side_effect=AssertionError('visual model must not be called'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site, auto=False))
    assert chat.await_count == 0
    assert report['status'] == 'passed' and report['proof']['protocol'] == 4
    save_proposal(site, files, report)
    receipt = app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    assert chat.await_count == 0
    assert receipt['source_state'] == 'written'
    assert receipt['file_hashes']['style.css'] == sha256(files['style.css']['after'].encode()).hexdigest()
    assert (site[2] / 'style.css').read_text() == files['style.css']['after']


def test_deterministic_render_issue_blocks_write_without_model(site, monkeypatch):
    checker = render_gate.check_files
    def blocked(files, entries, **kwargs):
        result = checker(files, entries, **kwargs)
        result['issues'] = [dict(entry='index.html', kind='horizontal_overflow', viewport=dict(width=390))]
        return result
    monkeypatch.setattr(render_gate, 'check_files', blocked)
    chat = AsyncMock(side_effect=AssertionError('visual model must not be called'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    report = asyncio.run(gate.inspect_batch(site[0], site[1], site[2], site[3], site[4], site[5],
                                            site[6], site[8], site[9], {}, coverage=site[7]))
    files = site[6]
    assert report['status'] == 'layout' and report.get('proof', {}).get('protocol') == 4, report
    save_proposal(site, files, report)
    with pytest.raises(HTTPException) as exc:
        app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    assert exc.value.status_code == 409
    assert chat.await_count == 0
    assert (site[2] / 'style.css').read_text() == '.home-card { width: auto; }'


def test_postwrite_and_release_ignore_legacy_visual_verdict(site, monkeypatch):
    calls = 0
    checker = render_gate.check_files
    def count_render_calls(files, entries, **kwargs):
        nonlocal calls
        calls += 1
        return checker(files, entries, **kwargs)
    monkeypatch.setattr(render_gate, 'check_files', count_render_calls)
    chat = AsyncMock(side_effect=AssertionError('visual model must not be called'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    files, report = asyncio.run(repair.check(*site, auto=False))
    save_proposal(site, files, report)
    Image.new('RGB', (32, 32), 'red').save(site[1].parent / 'design.png')
    receipt = app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)
    assert receipt['source_state'] == 'written' and calls == 2
    # Existing model-derived labels/status fields are not re-evaluated at release time.
    site[3]['write_receipt']['render_check']['status'] = 'design'
    gate.authorize_release('demo', site[3], site[2])
    assert chat.await_count == 0


def test_legacy_receipt_integrity_fallback_does_not_recheck_model_report(site):
    pid, _, root, project, _, _, changes, *_ = site
    path = root / 'style.css'
    expected = sha256(path.read_bytes()).hexdigest()
    summary = site[1].with_name('implementation-summary.json')
    summary.write_text(json.dumps({'task_id': 'legacy-task', 'files': {'style.css': {'after': expected}}}))
    project['write_receipt'] = dict(files=['style.css'], pages=[dict(page_id='home')], task_id='legacy-task',
                                   source_state='written',
                                   render_check={'status': 'unverified', 'proof': {'protocol': 3}})
    gate.authorize_release(pid, project, root)
    path.write_text('external change')
    with pytest.raises(HTTPException):
        gate.authorize_release(pid, project, root)


def test_page_coverage_consistency_is_optional():
    from frontloom.implementation_sources import resolve_page_model_edits
    result = json.dumps(dict(coverage=dict(page_id='home', component='main', files=['index.html'], summary='Update'),
                             edits=[dict(path='index.html', old='Before', new='After')]))
    changes, coverage, _ = resolve_page_model_edits(result, {'index.html': '<main>Before</main>'}, 'home')
    assert changes['index.html'] == '<main>After</main>'
    assert coverage['consistency'] == ''


def test_legacy_visual_report_is_rechecked_deterministically_without_model_call(site, monkeypatch):
    pid, _, root, project, designs, _, changes, *_ = site
    legacy = dict(status='review', version='old', pages=[dict(page_id='home', entry='index.html', status='review', issues=[])],
                  proof={'protocol': 3})
    chat = AsyncMock(side_effect=AssertionError('visual model must not be called'))
    monkeypatch.setattr(app, 'chat_with_channel', chat)
    checked = gate.require(legacy, root, project, designs, pid, changes)
    assert checked['proof']['protocol'] == 4 and checked['status'] == 'passed' and checked['legacy_rechecked']
    assert chat.await_count == 0
    assert sha256((root / 'style.css').read_bytes()).hexdigest() == changes['style.css']['before']


def test_upload_never_renders(monkeypatch):
    monkeypatch.setattr(render_gate, 'check_files', lambda *a, **kw: pytest.fail('upload must not launch a browser'))
    from fastapi.testclient import TestClient
    with TestClient(app.app) as client:
        data = client.post('/api/projects/inspect-upload', content='<script>throw 1</script>',
                           headers={'x-frontloom-filename': 'x.html'}).json()
    assert data['render_verified'] is False and data['render_check']['status'] == 'unverified'


def test_shared_repair_slices_remain_limited_to_authorized_selectors():
    from frontloom.visual_repair import repair_context, apply_rules
    files = {'shared.css': dict(after='.leftPane{width:16%}.rightPane{width:16%}' * 500)}
    targets = {pid: dict(entry=pid + '.html', issues=[gate.issue('narrow_primary', 390)],
                         geometry={'390': dict(anchors=['.' + pid + 'Pane'])}) for pid in ('left', 'right')}
    sources, visible = repair_context.excerpts(files, {p: list(files) for p in targets}, targets)
    with pytest.raises(ValueError):
        apply_rules(files, visible, targets, [dict(page_id='left', file='shared.css',
            selector='.rightPane', properties={'width': '100%'})], False)


def test_workspace_repair_keeps_stage_specific_selector_and_byte_cap():
    from frontloom.visual_repair import repair_context
    text = ('.other{width:16%}' * 900 + '@media(min-width:900px){.target{width:87%}}'
            + 'body[data-workspace-stage="design"] .target{width:55%}'
            + ''.join(f'.target .part{i}{{width:16%;font-family:"{"汉" * 65}"}}' for i in range(100)))
    page = dict(entry='index.html#inventory', issues=[gate.issue('narrow_primary', 390)],
                geometry={'390': dict(anchors=['.target'])})
    files = {'style.css': dict(after=text)}
    sources, _ = repair_context.excerpts(files, {'p': list(files)}, {'p': page})
    wire = json.dumps(sources['style.css'], ensure_ascii=False)
    assert 1200 < len(wire.encode()) <= 1800 and '.target' in wire
    assert not any(marker in wire for marker in ('.other', '87%', '55%'))


def test_visual_gate_no_longer_exports_comparison_entrypoint():
    assert not hasattr(gate, 'compare')


def test_unknown_repair_request_keeps_deterministic_layout_block(site, monkeypatch):
    original = dict(version='render-v1', status='layout', proof={'protocol': 4},
                    pages=[dict(page_id='home', entry='index.html', status='layout',
                                issues=[gate.issue('narrow_primary', 390)])])
    monkeypatch.setattr(gate, 'inspect_batch', AsyncMock(return_value=original))
    async def stalled(*args, **kwargs):
        await asyncio.Event().wait()

    correction = AsyncMock(side_effect=stalled)
    monkeypatch.setattr(app, 'chat_with_channel', correction)
    monkeypatch.setattr(app.generation, 'MODEL_CALL_SECONDS', .05)

    files, report = asyncio.run(repair.check(*site))

    assert files == site[6]
    assert report['status'] == 'layout' and report['correction_unknown']
    assert report['pages'] == original['pages']
    assert correction.await_count == 1


def test_shared_page_regression_cannot_be_hidden_by_target_improvement():
    previous = {'pages': [
        dict(page_id='home', status='layout', issues=[gate.issue('narrow_primary', 390)]),
        dict(page_id='other', status='passed', issues=[]),
    ]}
    candidate = {'pages': [
        dict(page_id='home', status='passed', issues=[]),
        dict(page_id='other', status='layout', issues=[gate.issue('horizontal_overflow', 390)]),
    ]}
    assert not repair.improved(previous, candidate, {'home'})


def test_receipt_save_failure_rolls_back_every_written_candidate(site, monkeypatch):
    files, report = asyncio.run(repair.check(*site, auto=False))
    save_proposal(site, files, report)

    def fail_store(*_):
        raise OSError('simulated receipt persistence failure')

    monkeypatch.setattr(app, 'store', fail_store)
    with pytest.raises(HTTPException) as exc:
        app.logged_apply('demo', app.ApplyImplementationInput(token='token'), None)

    assert exc.value.status_code == 422
    assert (site[2] / 'style.css').read_text() == '.home-card { width: auto; }'
    assert 'write_receipt' not in site[3]
