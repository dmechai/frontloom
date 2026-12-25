"""Check the published Compose examples without starting containers."""
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.fixture
def compose(tmp_path):
    if not shutil.which('docker') or subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode:
        pytest.skip('Docker Compose is not installed')
    root = Path(__file__).resolve().parents[1]
    shutil.copy(root / 'compose.yaml', tmp_path)

    def render(*args):
        output = subprocess.check_output(
            ['docker', 'compose', *args, 'config', '--format', 'json'],
            cwd=tmp_path, env={'PATH': os.environ['PATH'], 'HOME': os.environ['HOME']},
        )
        return json.loads(output)['services']

    return render


def test_default_workspace(compose, tmp_path):
    for sample in (False, True):
        if sample:
            shutil.copy(Path(__file__).resolve().parents[1] / '.env.example', tmp_path / '.env')
        services = compose()
        assert set(services) == {'frontloom'}
        app = services['frontloom']
        assert app['ports'][0]['host_ip'] == '127.0.0.1'
        assert app['ports'][0]['published'] == '8793'
        assert {v['target']: Path(v['source']) for v in app['volumes']} == {
            '/app/data': tmp_path / 'data', '/workspace/projects': tmp_path / 'projects',
        }
        for name in ('ALLOWED_PROJECT_ROOTS', 'WRITABLE_PROJECT_ROOTS'):
            assert app['environment'][name] == '/workspace/projects'


def test_optional_workspace(compose, tmp_path):
    for directory in (None, tmp_path / 'custom'):
        if directory:
            (tmp_path / '.env').write_text(f'FRONTLOOM_DOMAIN_PROJECTS_DIR={directory}\n')
        app = compose('--profile', 'public')['public-workspace']
        target = f'/host{directory}' if directory else '/host/projects'
        assert app['environment']['WRITABLE_PROJECT_ROOTS'] == target
        assert {v['target']: Path(v['source']) for v in app['volumes']} == {
            '/app/data': tmp_path / 'data/public', '/app/deploy': tmp_path / 'data/deploy',
            target: directory or tmp_path / 'projects',
        }
