import json
import os
import subprocess
from hashlib import sha256
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from frontloom import app, deployment, static_preview as static, render_gate


@pytest.fixture
def static_site(monkeypatch, tmp_path):
    source = tmp_path / 'seven-pages'
    source.mkdir()
    (source / 'index.html').write_text('<title>Home</title><a href="/about.html">About</a><link rel="stylesheet" href="/style.css"><script src="/app.js"></script>')
    (source / 'about.html').write_text('<title>About</title><a href="index.html">Home</a><a href="/">Root</a>')
    (source / 'style.css').write_text('body { color: #123; }')
    (source / 'app.js').write_text('document.documentElement.dataset.ready = "yes"; fetch("/api/config").then(() => document.documentElement.dataset.workbench = "reachable").catch(() => document.documentElement.dataset.workbench = "blocked");')
    publish = tmp_path / 'releases'
    publish.mkdir()
    monkeypatch.setattr(static, 'PUBLISH', publish)
    workspace = 'a' * 64
    project_id = '123456789abc'
    for key, value in dict(data_dir=tmp_path / 'data', allowed_project_roots=str(source),
                           writable_project_roots=str(source), isolate_browser_workspaces=True,
                           deployment_projects=f'{source}={static.RECIPE}', deployment_queue=tmp_path / 'unused').items():
        monkeypatch.setattr(app.settings, key, value)
    monkeypatch.setattr(app.visual_gate, 'authorize_release', lambda *args: None)
    monkeypatch.setattr(app.render_gate, 'check_files', lambda files, entries, **kwargs: {
        'status': 'passed', 'checked': [{'entry': entry, 'pageErrors': []} for entry in entries]})
    project = {'name': 'synthetic-seven', 'path': str(source), 'writable': True, 'pages': [], 'artifacts': []}
    index = app.settings.data_dir / workspace / 'projects.json'
    index.parent.mkdir(parents=True)
    index.write_text(json.dumps({project_id: project}))
    with TestClient(app.app) as client:
        client.cookies.set('frontloom_workspace', workspace)
        yield client, source, project_id, project, index, publish


def receipt_for(site):
    _, root, project_id, project, index, _ = site
    assets, _ = app.visual_gate.bundle(root, {})
    routes = {name: f'page-{number}' for number, name in enumerate(sorted(n for n in assets if n.endswith('.html')))}
    text_names = sorted(name for name in assets if not name.lower().endswith(('.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf')))
    receipt = {'files': text_names, 'pages': [], 'source_state': 'written',
               'render_check': {'page_ids': list(routes.values()), 'status': 'passed',
                                'proof': {'candidate_sha256': app.visual_gate.digest(assets), 'routes': routes}}}
    changes = {name: {'after': (root / name).read_text(encoding='utf-8')}
               for name in receipt['files'] if not name.lower().endswith(('.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf'))}
    token = app.browser_workspace.set(index.parent.name)
    try:
        static.bind(root, receipt, project_id, changes)
    finally:
        app.browser_workspace.reset(token)
    project['write_receipt'] = receipt
    index.write_text(json.dumps({project_id: project}))
    return {'token': receipt['deployment_token']}


def test_static_write_receipt_is_bound_during_the_existing_writeback_handoff(static_site):
    _, root, project_id, project, _, _ = static_site
    names = ['index.html', 'about.html', 'style.css', 'app.js']
    receipt = {'files': names, 'source_state': 'written',
               'render_check': {'status': 'passed', 'proof': {'candidate_sha256': 'candidate', 'routes': {}}}}
    changes = {name: {'after': (root / name).read_text(encoding='utf-8')} for name in names}
    deployment.issue_token(root, receipt, project_id, project, changes)
    assert receipt['deployment_token']
    assert receipt['preview_project'] == project_id
    assert receipt['preview_manifest'] == static.scan(root)


def test_static_project_gets_project_scoped_preview_and_sandboxed_routes(static_site):
    client, _, project_id, _, _, publish = static_site
    payload = receipt_for(static_site)
    info = client.get(f'/api/projects/{project_id}').json()['deployment']
    assert info['target'] == '8795-static' and info['preview_url'] == f'/preview/{project_id}/'
    assert client.post(f'/api/implementation/{project_id}/deploy', json={'token': 'wrong'}).status_code == 403
    job = client.post(f'/api/implementation/{project_id}/deploy', json=payload).json()['job']
    assert client.get(f'/api/deployments/{job}').json() == {'status': 'succeeded'}
    landing = client.get(f'/preview/{project_id}/')
    assert landing.status_code == 200 and landing.url.path == f'/preview/{project_id}/'
    assert 'sandbox="allow-scripts"' in landing.text
    assert f'/preview-content/{project_id}/{job}/index.html' in landing.text
    assert client.get(f'/preview-content/{project_id}/{job}/index.html').status_code == 404
    isolated = client.get(f'/preview-content/{project_id}/{job}/index.html', headers={'sec-fetch-dest': 'iframe'})
    assert isolated.status_code == 200 and 'About' in isolated.text
    assert 'sandbox allow-scripts' in isolated.headers['content-security-policy']
    assert isolated.headers['cache-control'] == 'private, no-store'
    assert f'/preview-content/{project_id}/{job}/about.html' in isolated.text
    assert 'body { color' in client.get(f'/preview-content/{project_id}/{job}/style.css').text
    assert client.get(f'/preview-content/{project_id}/{job}/app.js').status_code == 200
    assert client.get(f'/preview-content/{project_id}/{job}/../../api/config').status_code == 404
    assert client.get('/').text != landing.text
    workspace_key = sha256(('a' * 64).encode()).hexdigest()
    assert (publish / 'static' / workspace_key / project_id / job / 'index.html').is_file()


def test_static_release_state_is_separate_by_project_and_workspace(static_site):
    client, root, project_id, project, index, publish = static_site
    first = client.post(f'/api/implementation/{project_id}/deploy', json=receipt_for(static_site)).json()['job']
    second_id = 'abcdef123456'
    other_root = root.parent / 'other-static'
    other_root.mkdir()
    (other_root / 'index.html').write_text('<title>Other project</title>')
    (other_root / 'only.html').write_text('<h1>Other</h1>')
    app.settings.allowed_project_roots = f'{root}:{other_root}'
    app.settings.writable_project_roots = f'{root}:{other_root}'
    app.settings.deployment_projects = f'{root}={static.RECIPE}:{other_root}={static.RECIPE}'
    other_project = {'name': 'other', 'path': str(other_root), 'writable': True, 'pages': [], 'artifacts': []}
    index.write_text(json.dumps({project_id: project, second_id: other_project}))
    assets, _ = app.visual_gate.bundle(other_root, {})
    receipt = {'files': sorted(assets), 'pages': [], 'source_state': 'written',
               'render_check': {'page_ids': ['home'], 'status': 'passed',
                                'proof': {'candidate_sha256': app.visual_gate.digest(assets), 'routes': {'index.html': 'home'}}}}
    token = app.browser_workspace.set(index.parent.name)
    try:
        static.bind(other_root, receipt, second_id, {name: {'after': (other_root / name).read_text(encoding='utf-8')}
                                                      for name in receipt['files']})
    finally:
        app.browser_workspace.reset(token)
    other_project['write_receipt'] = receipt
    index.write_text(json.dumps({project_id: project, second_id: other_project}))
    second = client.post(f'/api/implementation/{second_id}/deploy', json={'token': receipt['deployment_token']}).json()['job']
    assert second != first
    assert f'/preview-content/{second_id}/{second}/index.html' in client.get(f'/preview/{second_id}/').text
    assert f'/preview-content/{project_id}/{first}/index.html' in client.get(f'/preview/{project_id}/').text
    assert client.get(f'/preview-content/{project_id}/{second}/index.html', headers={'sec-fetch-dest': 'iframe'}).status_code == 404
    assert client.get(f'/api/deployments/{second}').json() == {'status': 'succeeded'}
    workspace_key = sha256(('a' * 64).encode()).hexdigest()
    assert (publish / 'static' / workspace_key / project_id / first / 'index.html').is_file()
    assert (publish / 'static' / workspace_key / second_id / second / 'index.html').is_file()
    with TestClient(app.app) as stranger:
        stranger.cookies.set('frontloom_workspace', 'b' * 64)
        assert stranger.get(f'/preview/{project_id}/').status_code == 404
        assert stranger.get(f'/api/deployments/{first}').status_code == 404


def test_static_preview_chooses_stable_first_html_when_root_has_no_index(static_site):
    client, root, project_id, _, _, _ = static_site
    (root / 'index.html').unlink()
    job = client.post(f'/api/implementation/{project_id}/deploy', json=receipt_for(static_site)).json()['job']
    page = client.get(f'/preview/{project_id}/')
    assert page.status_code == 200 and f'/preview-content/{project_id}/{job}/about.html' in page.text


def test_static_manifest_rejects_symlinks_and_source_drift(static_site):
    client, root, project_id, _, _, _ = static_site
    (root / 'linked.html').symlink_to(root / 'index.html')
    with pytest.raises(ValueError):
        static.scan(root)
    (root / 'linked.html').unlink()
    payload = receipt_for(static_site)
    (root / 'app.js').write_text('changed after write')
    assert client.post(f'/api/implementation/{project_id}/deploy', json=payload).status_code == 403


@pytest.mark.skipif(not os.getenv('TEST_RENDER_IMAGE'), reason='requires isolated Chromium')
def test_static_release_runs_real_chromium_at_desktop_and_narrow_viewports(static_site, monkeypatch):
    client, _, project_id, _, _, _ = static_site
    root = Path(__file__).resolve().parents[1]
    checked = []

    def isolated_check(files, entries, **options):
        payload = {'files': files, 'entries': entries,
                   'candidate_sha256': render_gate._canonical_digest(files),
                   'capture': options.get('capture', False), 'workspace': options.get('workspace', False),
                   'selectors': options.get('selectors', ()), 'widths': options.get('widths', ())}
        command = ['docker', 'run', '--rm', '-i', '--network', 'none', '--cap-drop=ALL',
                   '--security-opt', f'seccomp={root}/security/render-check/seccomp.json',
                   '-v', f'{root}/frontloom/render_service/app.py:/srv/render-check/app.py:ro',
                   '-v', f'{root}/frontloom/render_service/navigation.py:/srv/render-check/navigation.py:ro',
                   os.environ['TEST_RENDER_IMAGE'], 'python', '-c',
                   'import sys,json,asyncio,app; print(json.dumps(asyncio.run(app.check(app.CheckRequest(**json.load(sys.stdin))))))']
        result = json.loads(subprocess.run(command, input=json.dumps(payload), text=True, capture_output=True,
                                           check=True, timeout=100).stdout)
        checked.extend(result['checked'])
        return result

    monkeypatch.setattr(render_gate, 'check_files', isolated_check)
    job = client.post(f'/api/implementation/{project_id}/deploy', json=receipt_for(static_site)).json()['job']
    status = client.get(f'/api/deployments/{job}').json()
    assert status == {'status': 'succeeded'}
    page = client.get(f'/preview-content/{project_id}/{job}/index.html', headers={'sec-fetch-dest': 'iframe'})
    assert page.status_code == 200 and 'sandbox allow-scripts' in page.headers['content-security-policy']
    viewports = {(item['viewport']['width'], item['viewport']['height']) for item in checked}
    assert (1440, 900) in viewports and (375, 812) in viewports
    assert all(not item['pageErrors'] for item in checked)
    workspace_key = sha256(('a' * 64).encode()).hexdigest()
    release_root = Path(static.PUBLISH) / 'static' / workspace_key
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    class PreviewHandler(SimpleHTTPRequestHandler):
        def do_GET(self):
            if self.path.startswith('/preview-content/') and self.path.endswith(('.html', '.htm')) \
                    and self.headers.get('Sec-Fetch-Dest') != 'iframe':
                self.send_error(404)
                return
            if self.path == f'/preview/{project_id}/':
                self._preview_shell = True
                frame = f'/preview-content/{project_id}/{job}/index.html'
                body = (f'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
                        f'<iframe title="Project preview" sandbox="allow-scripts" src="{frame}" style="width:100%;height:100vh;border:0"></iframe>').encode()
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

        def translate_path(self, path):
            path = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(path).path
            return str(release_root / path.removeprefix('/preview-content/'))

        def end_headers(self):
            policy = ("default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'"
                      if getattr(self, '_preview_shell', False) else static.SANDBOX_CSP)
            self.send_header('Content-Security-Policy', policy)
            self.send_header('Cache-Control', 'private, no-store')
            super().end_headers()

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(PreviewHandler, directory=str(release_root)))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f'http://127.0.0.1:{server.server_port}/preview/{project_id}/'
        script = Path(__file__).with_name('static-preview-browser.cjs')
        env = dict(os.environ, STATIC_PREVIEW_URL=url,
                   STATIC_PREVIEW_FRAME_URL=f'http://127.0.0.1:{server.server_port}/preview-content/{project_id}/{job}/index.html',
                   STATIC_PREVIEW_PROJECT=project_id,
                   NODE_PATH=os.getenv('NODE_PATH', '/root/.npm/_npx/e41f203b7505f1fb/node_modules'),
                   CHROME_BIN=os.getenv('CHROME_BIN', '/usr/bin/google-chrome'))
        result = subprocess.run(['node', str(script)], text=True, capture_output=True, env=env, timeout=45)
        assert result.returncode == 0, result.stdout + result.stderr
        assert 'STATIC_PREVIEW_BROWSER_OK' in result.stdout
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)



def test_static_preview_rollback_changes_only_the_project_pointer(static_site):
    client, root, project_id, _, _, _ = static_site
    first = client.post(f'/api/implementation/{project_id}/deploy', json=receipt_for(static_site)).json()['job']
    (root / 'about.html').write_text('<title>Revised</title><h1>Second version</h1>')
    second = client.post(f'/api/implementation/{project_id}/deploy', json=receipt_for(static_site)).json()['job']
    assert second != first and 'Second version' in client.get(
        f'/preview-content/{project_id}/{second}/about.html', headers={'sec-fetch-dest': 'iframe'}).text
    response = client.post(f'/api/implementation/{project_id}/restore-preview', json={'token': second})
    assert response.status_code == 200
    assert response.json() == {'source_state': 'unchanged', 'preview_state': 'restored', 'active': first}
    assert 'About' in client.get(f'/preview-content/{project_id}/{first}/index.html',
                                  headers={'sec-fetch-dest': 'iframe'}).text
    assert client.get(f'/preview-content/{project_id}/{second}/index.html', headers={'sec-fetch-dest': 'iframe'}).status_code == 404
    assert 'Second version' in (root / 'about.html').read_text()
