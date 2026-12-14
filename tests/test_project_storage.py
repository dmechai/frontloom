import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import frontloom.app as app
from frontloom import project_storage as storage


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app.settings, 'allowed_project_roots', str(tmp_path))
    app.projects_file().parent.mkdir()
    return tmp_path


def record(text):
    return {'source_mode': 'scratch', 'name': '测试', 'pages': [{'id': 'home'}],
            'artifacts': [{'id': 'art', 'page_id': 'home', 'prompt': text}]}


def test_analysis_status_and_success_time_survive_store_and_legacy_records(workspace):
    app.save_projects({'p': {'source_mode': 'scratch', 'name': 'legacy', 'pages': []}})
    legacy = app.project_record('p')
    assert legacy.get('last_analysis_success_at') is None
    app.store('p', {'source_read_status': {'state': 'ready'}})
    assert app.project_record('p').get('last_analysis_success_at') is None
    app.store('p', {'source_read_status': {'state': 'ready'}, '_analysis_success': True})
    first = app.project_record('p')
    success_at = first['last_analysis_success_at']
    assert first['last_analysis_status'] == 'success'
    app.store('p', {'source_read_status': {'state': 'failed', 'detail': '模型失败'}})
    after_failure = app.project_record('p')
    assert after_failure['last_analysis_success_at'] == success_at
    assert after_failure['last_analysis_status'] == 'failed'
    assert after_failure['last_analysis_detail'] == '模型失败'
    reloaded = app.load_projects()['p']
    assert reloaded['last_analysis_success_at'] == success_at
    assert reloaded['last_analysis_status'] == 'failed'


def test_legacy_read_and_lazy_migration(workspace):
    index = app.projects_file()
    data = record('Render a production-quality frontend UI screenshot\n\n备注')
    data['analysis'] = {'pages': data.pop('pages')}
    index.write_text(json.dumps({'p': data}))
    before = index.stat().st_mtime_ns
    with TestClient(app.app) as client:
        view = client.get('/api/projects/p').json()
        assert 'pages' not in view['analysis'] and view['pages'][0]['id'] == 'home'
        assert view['artifacts'][0]['has_prompt'] and 'prompt' not in view['artifacts'][0]
        url = '/api/artifacts/p/art/prompt'
        prompt = data['artifacts'][0]['prompt']
        assert client.get(url).json()['prompt'] == prompt
        assert index.stat().st_mtime_ns == before and not list(workspace.rglob('*.txt'))
        app.store('p', {'name': '改名'})
        assert 'prompt' not in app.project_record('p')['artifacts'][0]
        assert client.get(url).json()['prompt'] == prompt
        next(workspace.rglob('*.txt')).unlink()
        assert client.get(url).json() == {'prompt': ''}
        assert client.get('/api/artifacts/p/missing/prompt').status_code == 404


def test_sidecar_isolation_and_last_reference_cleanup(workspace):
    project = record('共享说明')
    project['artifacts'].append(dict(project['artifacts'][0], page_id='other'))
    app.save_projects({'p': project, 'q': project})
    token = app.browser_workspace.set('another')
    try:
        app.save_projects({'p': record('另一份')})
        assert app.artifact_prompt('p', 'art')['prompt'] == '另一份'
    finally:
        app.browser_workspace.reset(token)
    assert len(list(workspace.rglob('*.txt'))) == 3
    app.store('p', {'artifacts': app.project_record('p')['artifacts'][:1]})
    assert app.artifact_prompt('p', 'art')['prompt'] == '共享说明'
    app.store('p', {'artifacts': []})
    assert len(list(workspace.rglob('*.txt'))) == 2
    assert app.artifact_prompt('q', 'art')['prompt'] == '共享说明'
    app.save_projects({})
    assert len(list(workspace.rglob('*.txt'))) == 1


def test_failed_publish_keeps_old_prompt(workspace):
    app.save_projects({'p': record('原始')})
    real = storage.atomic_text

    def publish(path, text):
        if path == app.projects_file():
            assert len(list(workspace.rglob('*.txt'))) == 2
            raise OSError('写入中断')
        real(path, text)

    with patch.object(storage, 'atomic_text', publish), pytest.raises(OSError):
        app.save_projects({'p': record('修改')})
    assert app.artifact_prompt('p', 'art')['prompt'] == '原始'
    assert len(list(workspace.rglob('*.txt'))) == 1


def test_parallel_artifacts(workspace):
    app.save_projects({'p': dict(record(''), artifacts=[])})
    content = io.BytesIO()
    Image.new('RGB', (2, 2)).save(content, 'PNG')

    def save(i):
        return app.save_artifact('p', 'home', content.getvalue(), str(i), 'import', {})

    with ThreadPoolExecutor(max_workers=4) as pool:
        saved = list(pool.map(save, range(8)))
    retained = {a['id'] for a in app.project_record('p')['artifacts']}
    retired = {key for a in saved for key in a.get('retired_ids', [])}
    assert len(retained) == 2 and len(retired) == 6
    assert retained | retired == {a['id'] for a in saved}
    for i, artifact in enumerate(saved):
        path = app.workspace_data() / 'projects' / 'p' / artifact['filename']
        assert path.exists() == (artifact['id'] in retained)
        if path.exists():
            assert app.artifact_prompt('p', artifact['id'])['prompt'] == str(i)


def test_poll_only_stats_and_generation_rechecks_content(workspace, monkeypatch):
    source = workspace / 'index.html'
    source.write_text('before')
    metadata, _ = app.source_metadata(workspace)
    analysis = dict(design_brief='规范', design_brief_metadata=metadata,
                    design_brief_fingerprint=app.source_tree_fingerprint(workspace))
    app.save_projects({'p': dict(record(''), source_mode='server', path=str(workspace), analysis=analysis)})
    with TestClient(app.app) as client:
        def stale(query=''):
            return client.get('/api/projects/p' + query).json()['analysis']['design_brief_stale']

        with monkeypatch.context() as scope:
            original = Path.open

            def guarded(path, *args, **kwargs):
                assert path != source
                return original(path, *args, **kwargs)

            scope.setattr(Path, 'open', guarded)
            assert not stale()
            extra = workspace / 'new.js'
            extra.touch()
            assert stale()
            extra.unlink()
        ts = source.stat().st_mtime_ns
        source.write_text('change')
        os.utime(source, ns=(ts, ts))
        assert not stale()
        assert stale('?refresh=true') and stale()
        with pytest.raises(app.HTTPException) as exc:
            app.verify_generation('p', app.project_record('p'))
        assert exc.value.status_code == 409
