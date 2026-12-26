"""Check the published startup examples without starting containers."""
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def compose(tmp_path):
    if not shutil.which('docker') or subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode:
        pytest.skip('Docker Compose is not installed')
    shutil.copy(ROOT / 'compose.yaml', tmp_path)

    def render(*args):
        output = subprocess.check_output(
            ['docker', 'compose', *args, 'config', '--format', 'json'],
            cwd=tmp_path, env={'PATH': os.environ['PATH'], 'HOME': os.environ['HOME']},
        )
        return json.loads(output)['services']

    return render


@pytest.mark.parametrize('sample', [False, True])
def test_default_workspace(compose, tmp_path, sample):
    if sample:
        shutil.copy(ROOT / '.env.example', tmp_path / '.env')
    services = compose()
    assert set(services) == set(compose('--profile', '*')) == {'frontloom'}
    app = services['frontloom']
    assert app['read_only'] and not app.get('profiles')
    port, = app['ports']
    assert (port['host_ip'], port['published'], port['target']) == ('127.0.0.1', '8794', 8794)
    assert {v['target']: Path(v['source']) for v in app['volumes']} == {
        '/app/data': tmp_path / 'data/public', '/app/deploy': tmp_path / 'data/deploy',
        '/host/projects': tmp_path / 'projects',
    }
    env = app['environment']
    assert env['DATA_DIR'] == '/app/data'
    assert env['ALLOWED_PROJECT_ROOTS'] == '/host'
    assert env['WRITABLE_PROJECT_ROOTS'] == '/host/projects'
    assert env['ISOLATE_BROWSER_WORKSPACES'] == env['ALLOW_BROWSER_CHANNEL'] == 'true'


def test_workspace_overrides(compose, tmp_path):
    config = tmp_path / '.env'
    config.write_text('FRONTLOOM_PUBLIC_PORT=9100\nFRONTLOOM_PROJECTS_DIR=./custom\n'
                      'FRONTLOOM_PUBLIC_DATA_DIR=./records\nALLOW_BROWSER_CHANNEL=false\n')
    app = compose()['frontloom']
    assert app['ports'][0]['published'] == '9100'
    mounts = {v['target']: Path(v['source']) for v in app['volumes']}
    assert mounts['/host/projects'] == tmp_path / 'custom'
    assert mounts['/app/data'] == tmp_path / 'records'
    assert app['environment']['ALLOW_BROWSER_CHANNEL'] == 'false'
    directory = tmp_path / 'domain'
    target = f'/host{directory}'
    config.write_text(config.read_text() + f'FRONTLOOM_PORT=9200\nFRONTLOOM_DOMAIN_PROJECTS_DIR={directory}\n')
    app = compose()['frontloom']
    assert app['ports'][0]['published'] == '9200'
    assert app['environment']['WRITABLE_PROJECT_ROOTS'] == target
    assert {v['target']: Path(v['source']) for v in app['volumes']}[target] == directory
    config.write_text(config.read_text() + f'FRONTLOOM_WRITABLE_ROOTS={target}/demo\n')
    assert compose()['frontloom']['environment']['WRITABLE_PROJECT_ROOTS'] == f'{target}/demo'


def test_native_and_image_ports():
    for name in ('README.md', 'README.zh-CN.md'):
        text = (ROOT / name).read_text()
        assert 'uvicorn frontloom.app:app --host 127.0.0.1 --port 8794' in text
        assert 'http://localhost:8794' in text
    dockerfile = (ROOT / 'Dockerfile').read_text()
    assert 'EXPOSE 8794' in dockerfile
    assert json.loads(dockerfile.split('CMD ')[-1])[-2:] == ['--port', '8794']
