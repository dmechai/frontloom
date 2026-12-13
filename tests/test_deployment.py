from fastapi.testclient import TestClient

from frontloom import app, deployment


def test_disabled_deployment_is_not_exposed(monkeypatch, tmp_path):
    monkeypatch.setattr(app.settings, 'deployment_projects', '')
    receipt = {}
    deployment.issue_token(tmp_path, receipt)
    assert not receipt
    with TestClient(app.app) as client:
        assert client.post('/api/implementation/p/deploy').status_code == 404
        assert client.get('/api/deployments/' + 'a' * 32).status_code == 404
        paths = client.get('/openapi.json').json()['paths']
        assert not any('/deploy' in path for path in paths)


def test_only_configured_projects_queue_and_pending_is_exclusive(monkeypatch, tmp_path):
    monkeypatch.setattr(app.settings, 'deployment_projects', f'{tmp_path}=fixture')
    monkeypatch.setattr(app.settings, 'deployment_queue', tmp_path)
    receipt = {}
    deployment.issue_token(tmp_path / 'other', receipt)
    assert not receipt
    deployment.issue_token(tmp_path, receipt)
    monkeypatch.setattr(app, 'project_path', lambda project_id: tmp_path)
    monkeypatch.setattr(app, 'project_record', lambda project_id: {'writable': True, 'write_receipt': receipt})
    with TestClient(app.app) as client:
        path = '/api/implementation/p/deploy'
        assert client.post(path, json={'token': 'wrong'}).status_code == 403
        payload = {'token': receipt['deployment_token']}
        queued = client.post(path, json=payload)
        assert queued.status_code == 202
        job = queued.json()['job']
        assert client.post(path, json=payload).status_code == 409
        assert (tmp_path / 'pending').read_text() == f'{job} fixture\n'
        assert client.get('/api/deployments/' + job).json() == {'status': 'queued'}
        (tmp_path / job).write_text('done\n')
        assert client.get('/api/deployments/' + job).json() == {'status': 'done'}
