import json
import shutil
from hashlib import sha256

import pytest
from fastapi.testclient import TestClient

from frontloom import app, deployment, preview_deployment as preview, preview_review, preview_rollback


@pytest.fixture
def site(monkeypatch, tmp_path):
    root = tmp_path / 'snapshot'
    shutil.copytree(preview.STATIC, root / 'frontloom/static')
    publish = tmp_path / 'releases'
    publish.mkdir()
    monkeypatch.setattr(preview, 'SOURCE', root)
    monkeypatch.setattr(preview, 'PUBLISH', publish)
    workspace = 'a' * 64
    project_id = '123456789abc'
    for key, value in dict(data_dir=tmp_path / 'data', allowed_project_roots=str(root),
                           writable_project_roots=str(root), isolate_browser_workspaces=True,
                           preview_project_id=project_id, preview_workspace_sha256=sha256(workspace.encode()).hexdigest(),
                           deployment_projects=f'{root}=frontloom-8795', deployment_queue=tmp_path / 'never').items():
        monkeypatch.setattr(app.settings, key, value)
    # 这里隔离发布指针、旧记录和文件完整性；真实凭证另由视觉门禁集成测试覆盖。
    monkeypatch.setattr(app.visual_gate, 'authorize_release', lambda *args: None)
    monkeypatch.setattr(app.visual_gate, 'verify_output', lambda *args: None)
    project = {'name': 'self', 'writable': True, 'path': str(root), 'pages': [], 'artifacts': []}
    index = app.settings.data_dir / workspace / 'projects.json'
    index.parent.mkdir(parents=True)
    index.write_text(json.dumps({project_id: project}))
    with TestClient(app.app) as client:
        client.cookies.set('frontloom_workspace', workspace)
        yield client, root, project_id, project, index
    assert not app.settings.deployment_queue.exists()


def write(site, name='style.css', extra='/* preview-only */'):
    _, root, pid, project, index = site
    path = preview.PREFIX + name
    text = (root / path).read_text() + extra
    (root / path).write_text(text)
    receipt = {'files': [path], 'pages': []}
    token = app.browser_workspace.set(index.parent.name)
    try:
        deployment.issue_token(root, receipt, pid, project, {path: {'after': text}})
    finally:
        app.browser_workspace.reset(token)
    project['write_receipt'] = receipt
    index.write_text(json.dumps({pid: project}))
    return {'token': receipt['deployment_token']}


def test_private_static_release_survives_restart_and_failed_retry(site):
    client, root, pid, project, index = site
    url = f'/api/implementation/{pid}/deploy'
    payload = write(site)
    assert client.post(url, json={'token': 'wrong'}).status_code == 403
    before = (index.stat().st_mtime_ns, index.read_bytes())
    job = client.post(url, json=payload).json()['job']
    assert client.post(url, json=payload).json()['job'] == job
    assert client.get('/api/deployments/' + job).json()['status'] == 'succeeded'
    assert client.get('/api/projects/' + pid).json()['deployment']['status'] == 'succeeded'
    assert (index.stat().st_mtime_ns, index.read_bytes()) == before
    page = client.get('/')
    assert 'private' in page.headers['cache-control'] and '?v=' + job in page.text
    assert job not in client.get('/?workbench=1').text
    css = '/static/style.css?v=' + job
    assert 'preview-only' in client.get(css).text
    assert job in client.get('/static/app.js?v=' + job).text
    with TestClient(app.app) as fresh:
        assert job not in fresh.get('/').text
        assert 'preview-only' not in fresh.get(css).text
        assert fresh.get('/api/deployments/' + job).status_code == 404
        fresh.cookies.clear()
        fresh.cookies.set('frontloom_workspace', index.parent.name)
        assert job in fresh.get('/').text
    payload = write(site, 'review.js', '\n// second')
    path = root / 'frontloom/static/style.css'
    original = path.read_bytes()
    path.write_text('modified outside receipt')
    failed = client.post(url, json=payload).json()['job']
    assert client.get('/api/deployments/' + failed).json() == {'status': 'failed', 'error': 'integrity'}
    assert client.get('/api/projects/' + pid).json()['deployment']['status'] == 'failed'
    assert job in client.get('/').text
    path.write_bytes(original)
    retry = client.post(url, json=payload).json()['job']
    assert retry in client.get('/').text
    assert 'preview-only' in client.get('/static/style.css?v=' + retry).text
    with pytest.raises(ValueError):
        preview_rollback.rollback(job)
    preview_rollback.rollback(retry)
    assert job in client.get('/').text
    assert client.get('/api/deployments/' + retry).json()['status'] == 'failed'


def test_other_workspace_and_project_publish_to_separate_state(site, monkeypatch):
    client, root, pid, project, index = site
    monkeypatch.setattr(app.settings, 'preview_workspace_sha256', '')
    monkeypatch.setattr(app.settings, 'preview_project_id', '')
    first = client.post(f'/api/implementation/{pid}/deploy', json=write(site)).json()['job']
    workspace, other = 'b' * 64, 'abcdef123456'
    other_index = index.parent.parent / workspace / 'projects.json'
    other_index.parent.mkdir()
    with TestClient(app.app) as second:
        second.cookies.set('frontloom_workspace', workspace)
        payload = write((second, root, other, dict(project, write_receipt=None), other_index))
        url = f'/api/implementation/{other}/deploy'
        assert client.post(url, json=payload).status_code == 404
        job = second.post(url, json=payload).json()['job']
        assert job in second.get('/').text and first not in second.get('/').text
        assert second.get('/api/deployments/' + first).status_code == 404
        assert (preview.PUBLISH / sha256(workspace.encode()).hexdigest() / job / 'index.html').is_file()
    assert first in client.get('/').text and job not in client.get('/').text
    assert client.get('/api/deployments/' + job).status_code == 404


def test_legacy_workbench_preview_coexists_with_static_recipe_mapping(site, monkeypatch):
    client, root, pid, _, _ = site
    static_root = root.parent / 'independent-static'
    monkeypatch.setattr(app.settings, 'deployment_projects',
                        f'{root}={preview.RECIPE}:{static_root}=frontloom-static-8795')
    payload = write(site)
    job = client.post(f'/api/implementation/{pid}/deploy', json=payload).json()['job']
    assert client.get(f'/api/deployments/{job}').json()['status'] == 'succeeded'
    assert '?v=' + job in client.get('/').text
    assert job not in client.get('/?workbench=1').text
    assert 'preview-only' in client.get('/static/style.css?v=' + job).text


def test_failed_publish_reports_reason_and_retains_previous_release(site):
    client, _, pid, _, _ = site
    url = f'/api/implementation/{pid}/deploy'
    first = client.post(url, json=write(site)).json()['job']
    failed = client.post(url, json=write(site, 'app.js', '\nconst = ;')).json()['job']
    assert client.get('/api/deployments/' + failed).json() == {'status': 'failed', 'error': 'syntax'}
    assert first in client.get('/').text


def test_interrupted_publish_retains_last_release(site, monkeypatch):
    client, _, pid, _, _ = site
    url = f'/api/implementation/{pid}/deploy'
    first = client.post(url, json=write(site)).json()['job']
    payload = write(site, 'app.js', '\n// next')
    real = preview.atomic_text

    def interrupt(path, text):
        if json.loads(text)['status'] == 'succeeded':
            raise OSError('interrupted')
        real(path, text)

    monkeypatch.setattr(preview, 'atomic_text', interrupt)
    job = client.post(url, json=payload).json()['job']
    assert client.get('/api/deployments/' + job).json()['status'] == 'failed'
    assert first in client.get('/').text
    preview_rollback.rollback(first)
    assert first not in client.get('/').text


@pytest.mark.parametrize('legacy', [None, {}, {'files': ['frontloom/static/style.css']}, {'deployment_token': 'old'}])
def test_legacy_never_reauthorized_by_get_or_post(site, legacy):
    client, _, pid, project, index = site
    project['write_receipt'] = legacy
    index.write_text(json.dumps({pid: project}))
    before = (index.stat().st_mtime_ns, index.read_bytes())
    assert client.get('/api/projects/' + pid).json()['deployment']['target'] == '8795'
    assert client.post(f'/api/implementation/{pid}/deploy', json={'token': 'old'}).status_code == 403
    assert (index.stat().st_mtime_ns, index.read_bytes()) == before
    assert not list(preview.PUBLISH.iterdir())


@pytest.mark.parametrize('count', [6, 8])
def test_review_once_only_by_owner_and_only_matching_snapshot(site, monkeypatch, tmp_path, count):
    client, root, pid, project, index = site
    files = [preview.PREFIX + name for name in ('index.html', 'style.css', 'workspace.js', 'inventory.js',
                                               'review.js', 'briefs.js', 'delivery.js', 'design.js')[:count]]
    monkeypatch.setattr(preview, 'BASE', tmp_path / 'base.json')
    preview.BASE.write_text(json.dumps({name: sha256((preview.STATIC / name).read_bytes()).hexdigest()
                                        for name in preview.ASSETS}))
    for path in files:
        with (root / path).open('a') as stream:
            stream.write('\n/* reviewed */')
    project['write_receipt'] = {'at': '2026-12-15', 'files': sorted(files), 'pages': []}
    index.write_text(json.dumps({pid: project}))
    before = (index.stat().st_mtime_ns, index.read_bytes())
    review = preview_review.inspect_workspace()
    payload = {'fingerprint': review['fingerprint'], 'confirmed': True}
    url = f'/api/implementation/{pid}'
    confirm = url + '/confirm-preview'
    detail = f'/api/projects/{pid}'
    assert client.post(confirm, json=payload).status_code == 409
    monkeypatch.setattr(app.settings, 'preview_review_sha256', '0' * 64)
    assert 'review' not in client.get(detail).json()['deployment']
    assert client.post(confirm, json=payload).status_code == 409
    monkeypatch.setattr(app.settings, 'preview_review_sha256', review['fingerprint'])
    assert client.get(detail).json()['deployment']['review'] == review
    with TestClient(app.app) as stranger:
        assert stranger.post(confirm, json=payload).status_code == 403
    assert client.post(confirm, json={**payload, 'confirmed': False}).status_code == 403
    assert client.post(confirm, json={**payload, 'fingerprint': 'old'}).status_code == 409
    path = root / preview.PREFIX / 'style.css'
    original = path.read_bytes()
    path.write_bytes(original + b' ')
    assert client.post(confirm, json=payload).status_code == 409
    path.write_bytes(original)
    assert before == (index.stat().st_mtime_ns, index.read_bytes())
    signed = client.post(confirm, json=payload).json()
    assert signed['preview_hashes'] == review['hashes']
    assert client.post(confirm, json=payload).status_code == 409
    assert not preview.state()
    token = {'token': signed['deployment_token']}
    path.write_bytes(original + b' ')
    failed = client.post(url + '/deploy', json=token).json()['job']
    assert client.get('/api/deployments/' + failed).json()['status'] == 'failed'
    path.write_bytes(original)
    job = client.post(url + '/deploy', json=token).json()['job']
    assert job in client.get('/').text and path.read_bytes() == original
    assert client.get(detail).json()['deployment']['reason'] == 'consumed'
    assert client.post(url + '/deploy', json=token).status_code == 403
    preview_rollback.rollback(job)
    assert client.post(url + '/deploy', json=token).status_code == 403
    index.write_bytes(before[1])
    assert client.post(confirm, json=payload).status_code == 409


def test_new_write_survives_unavailable_storage_and_stale_review(site, monkeypatch):
    client, _, pid, project, index = site
    monkeypatch.setattr(app.settings, 'preview_review_sha256', '0' * 64)
    project['write_receipt'] = {'preview_review': 'stale', 'preview_hashes': {'wrong': 'bad'}}
    preview.PUBLISH.rmdir()
    token = write(site)
    assert 'wrong' not in project['write_receipt']['preview_hashes']
    url = f'/api/implementation/{pid}/deploy'
    assert client.post(url, json=token).status_code == 503
    preview.PUBLISH.mkdir()
    before = index.stat().st_mtime_ns, index.read_bytes()
    assert client.get('/api/projects/' + pid).json()['deployment']['enabled']
    assert before == (index.stat().st_mtime_ns, index.read_bytes())
    assert client.post(url, json=token).json()['job'] in client.get('/').text


def test_wrong_project_disabled_worker_and_source_drift(site, monkeypatch):
    client, root, pid, project, index = site
    payload = write(site)
    url = f'/api/implementation/{pid}/deploy'
    other = '123456789abd'
    index.write_text(json.dumps({pid: project, other: project}))
    assert client.get('/api/projects/' + other).json()['deployment']['reason'] == 'unverified'
    assert client.post(f'/api/implementation/{other}/deploy', json=payload).status_code == 403
    preview.PUBLISH.rmdir()
    assert client.post(url, json=payload).status_code == 503
    preview.PUBLISH.mkdir()
    path = root / 'frontloom/static/core.js'
    path.write_text('not authorized')
    job = client.post(url, json=payload).json()['job']
    assert client.get('/api/deployments/' + job).json()['status'] == 'failed'
    path.unlink()
    path.symlink_to(preview.STATIC / 'core.js')
    with pytest.raises(ValueError):
        preview.bundle(root, project['write_receipt']['preview_hashes'])
    monkeypatch.setattr(app.settings, 'writable_project_roots', '')
    assert client.post(url, json=payload).status_code == 403
    receipt = {'files': ['frontloom/app.py']}
    preview.bind(receipt, {}, None)
    assert receipt.get('preview_unsupported') and 'deployment_token' not in receipt
