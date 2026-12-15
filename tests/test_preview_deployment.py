import json
import shutil
from hashlib import sha256

import pytest
from fastapi.testclient import TestClient

from frontloom import app, deployment, preview_deployment as preview, preview_rollback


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
    assert client.get('/api/deployments/' + failed).json()['status'] == 'failed'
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


def test_wrong_project_disabled_worker_and_source_drift(site, monkeypatch):
    client, root, pid, project, index = site
    payload = write(site)
    url = f'/api/implementation/{pid}/deploy'
    other = '123456789abd'
    index.write_text(json.dumps({pid: project, other: project}))
    assert client.post(f'/api/implementation/{other}/deploy', json=payload).status_code == 403
    preview.PUBLISH.rmdir()
    assert client.post(url, json=payload).status_code == 403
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
