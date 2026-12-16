import asyncio
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from frontloom import app as service
from frontloom.source_index import Index


STAGES = ['/#setup', '/#inventory', '/#spec', '/#design', '/#implementation', '/', '/#design-review']
OLD = ['/#briefs', '/#projectHistory']


def test_repo_legacy_inventory(tmp_path, monkeypatch):
    root = Path(__file__).resolve().parents[1]
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    pid = 'legacy-nine'
    pages = []
    for n, path in enumerate(STAGES + OLD):
        brief = tmp_path / f'{n}.md'
        brief.write_text(f'旧简报 {path}')
        pages.append(dict(id=f'p{n}', path=path, title=path, selected=True,
                          document=brief.read_text(), document_file=str(brief)))
    service.save_projects({pid: dict(name='历史盘点', path=str(root), pages=pages, artifacts=[], analysis={})})
    for _ in range(2):
        result = asyncio.run(service.static_candidates(pid))
        assert {p['path'] for p in result['pages'] if p.get('category') == 'page'} == set(STAGES)
        assert {p['path'] for p in result['pages'] if p['selected']} == set(STAGES)
        archived = result['archived_pages']
        assert {p['path']: p['merged_into'] for p in archived} == dict(zip(OLD, ['p1', 'p0']))
        assert all(p['selected'] is False and p['discovery'] == 'legacy_excluded' for p in archived)
    sources = service.selected_sources(Index.scan(root), result)
    assert {p['id'] for p in sources} == {p['id'] for p in result['pages']}
    for old in archived:
        with pytest.raises(service.HTTPException) as error:
            service.update_page_selection(pid, service.PageSelectionInput(page_ids=[old['id']], selected=True))
        assert error.value.status_code == 422
        with pytest.raises(service.HTTPException) as error:
            service.update_page(pid, old['id'], {'selected': True})
        assert error.value.status_code == 404
        with pytest.raises(service.HTTPException) as error:
            service.check_image_inputs(result | {'analysis': {'inventory_confirmed': True}}, [old['id']], legacy=True)
        assert error.value.status_code == 409
        with pytest.raises(service.HTTPException) as error:
            service.confirm_scope(pid, service.InventoryScopeInput(selected_page_ids=[old['id']]), None)
        assert error.value.status_code == 422
    index = service.projects_file()
    before = index.stat().st_mtime_ns, index.read_bytes()
    service.get_project(pid)
    assert before == (index.stat().st_mtime_ns, index.read_bytes())
    if os.getenv('CHROME_BIN') and shutil.which('node'):
        run_chrome()
    saved = service.load_projects()[pid]
    originals = [p for p in saved['pages'] if p.get('document_file')]
    assert len(originals) == 7 and len(saved['archived_pages']) == 2
    for page in originals + saved['archived_pages']:
        assert page['document'] == Path(page['document_file']).read_text() == f"旧简报 {page['path']}"


def run_chrome():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        server = uvicorn.Server(uvicorn.Config(service.app, log_level='error', lifespan='off'))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(.025)
            assert server.started
            subprocess.run(['node', Path(__file__).with_name('legacy-inventory.cjs'),
                            f'http://127.0.0.1:{sock.getsockname()[1]}'], check=True, timeout=45)
        finally:
            server.should_exit = True
            thread.join(5)
