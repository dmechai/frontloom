from fastapi.testclient import TestClient

from frontloom import app, deployment


def test_disabled_deployment_is_not_exposed(monkeypatch, tmp_path):
    monkeypatch.setattr(app.settings, 'deployment_projects', '')
    receipt = {}
    deployment.issue_token(tmp_path, receipt)
    assert not receipt
    with TestClient(app.app) as client:
        assert client.get('/api/config').json()['deployment_enabled'] is False
        assert client.post('/api/implementation/p/deploy').status_code == 404
        assert client.get('/api/deployments/' + 'a' * 32).status_code == 404
        paths = client.get('/openapi.json').json()['paths']
        assert not any('/deploy' in path for path in paths)


def test_project_deployment_status_and_half_open_worker_guard(monkeypatch, tmp_path):
    source = tmp_path / 'site'
    source.mkdir()
    (source / 'index.html').write_text('<main>Demo</main>', encoding='utf-8')
    queue = tmp_path / 'deploy-queue'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app.settings, 'allowed_project_roots', str(tmp_path))
    monkeypatch.setattr(app.settings, 'writable_project_roots', str(tmp_path))

    with TestClient(app.app) as client:
        project_id = client.post('/api/projects', json={'path': str(source), 'writable': True}).json()['id']
        projects_json = tmp_path / 'data' / 'projects.json'

        # 1. 环境未开启部署（如 8795 清空 DEPLOYMENT_PROJECTS）
        monkeypatch.setattr(app.settings, 'deployment_projects', '')
        before = (projects_json.stat().st_mtime_ns, projects_json.read_bytes())
        assert client.get('/api/config').json()['deployment_enabled'] is False
        view = client.get(f'/api/projects/{project_id}').json()
        assert view['deployment'] == {'enabled': False, 'configured': False, 'worker_ready': False, 'reason': 'disabled'}
        assert (projects_json.stat().st_mtime_ns, projects_json.read_bytes()) == before

        # 2. 环境开启了其他项目，但当前项目未配置
        monkeypatch.setattr(app.settings, 'deployment_projects', f'{tmp_path / "other"}=other')
        view = client.get(f'/api/projects/{project_id}').json()
        assert view['deployment'] == {'enabled': False, 'configured': False, 'worker_ready': False, 'reason': 'project_not_configured'}

        # 3. 半开状态（配置了 DEPLOYMENT_PROJECTS，但未挂载部署队列目录）-> 拒发 token 并明确返回 worker_unavailable
        monkeypatch.setattr(app.settings, 'deployment_projects', f'{source}=fixture')
        monkeypatch.setattr(app.settings, 'deployment_queue', queue)
        receipt = {}
        deployment.issue_token(source, receipt)
        assert not receipt
        view = client.get(f'/api/projects/{project_id}').json()
        assert view['deployment'] == {'enabled': False, 'configured': True, 'worker_ready': False, 'reason': 'worker_unavailable'}

        # 4. 部署队列就绪 -> 返回 enabled=True 并签发 token
        queue.mkdir()
        deployment.issue_token(source, receipt)
        assert 'deployment_token' in receipt
        view = client.get(f'/api/projects/{project_id}').json()
        assert view['deployment'] == {'enabled': True, 'configured': True, 'worker_ready': True, 'reason': 'ready'}


def test_preview_recipe_is_selected_by_exact_project_mapping(monkeypatch, tmp_path):
    root = tmp_path / 'legacy-workbench'
    root.mkdir()
    queue = tmp_path / 'queue'
    queue.mkdir()
    monkeypatch.setattr(app.settings, 'deployment_projects',
                        f'{root}=fixture:{tmp_path / "other"}=x-frontloom-8795-suffix')
    monkeypatch.setattr(app.settings, 'deployment_queue', queue)
    monkeypatch.setattr(app, 'project_record', lambda _: {})
    monkeypatch.setattr(app, 'project_path', lambda _: root)
    assert deployment.deployment_recipe(root) == 'fixture'
    status = deployment.deployment_status_info(root, '123456789abc', {})
    assert status['enabled'] is True and status['reason'] == 'ready'


def test_public_upload_cannot_use_server_deployment(monkeypatch, tmp_path):
    monkeypatch.setattr(app.settings, 'deployment_projects', f'{tmp_path}=fixture')
    monkeypatch.setattr(app.settings, 'deployment_queue', tmp_path)
    monkeypatch.setattr(app.settings, 'deployment_preview_urls', {'fixture': 'https://example.org/preview'})
    assert deployment.deployment_status_info(tmp_path)['preview_url'] == 'https://example.org/preview'
    monkeypatch.setattr(app, 'project_record', lambda _: {'source_mode': 'scratch', 'writable': True,
                                                        'write_receipt': {'deployment_token': 'old'}})
    with TestClient(app.app) as client:
        assert client.post('/api/implementation/p/deploy', json={'token': 'old'}).status_code == 403
    assert not (tmp_path / 'pending').exists()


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
