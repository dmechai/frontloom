import asyncio
import json
import os
import shutil
import socket
import subprocess
import threading
import tempfile
import time
from pathlib import Path

import pytest
import uvicorn

from frontloom import app as service, page_analysis
from frontloom.source_index import Index


STAGES = ['/#setup', '/#inventory', '/#spec', '/#design', '/#implementation', '/', '/#design-review']
OLD = ['/#briefs', '/#projectHistory']


def test_legacy_draft_file_date_is_read_only(tmp_path, monkeypatch):
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    pid = '123456abcdef'
    draft = service.workspace_data() / 'projects' / pid / 'old.png'
    draft.parent.mkdir(parents=True)
    draft.write_bytes(b'legacy')
    service.save_projects({pid: dict(name='旧档', source_mode='scratch', pages=[], analysis={},
                                    artifacts=[dict(id='old', page_id='old-root', filename='old.png', created_at=None)])})
    index = service.projects_file()
    before = index.stat().st_mtime_ns, index.read_bytes()
    assert service.get_project(pid)['artifacts'][0]['file_modified_at']
    assert before == (index.stat().st_mtime_ns, index.read_bytes())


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
        children = {p['panelId']: p for p in result['pages'] if p.get('category') in ('dialog', 'state')}
        assert sum(p['category'] == 'dialog' for p in children.values()) == 10
        assert sum(p['category'] == 'state' for p in children.values()) == 11
        assert children['specStorageWarning']['title'] == '简报草稿存储提醒'
        assert children['specStorageWarning']['parent_path'] == '/#spec'
        assert children['imageDialog']['title'] == '设计稿预览'
        assert children['interactionDialog']['title'] == '操作确认'
        assert all(key != child['title'] for key, child in children.items())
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
    records = service.load_projects()
    historical = [dict(page, title=title, sources=['frontloom/static/index.html']) for page, title in zip(
        pages, ['项目接入', '源码盘点', '文档与设计简报', '设计画布', '实现与交付', '首页', '设计审阅', '交付', '接入说明'])]
    historical[0]['title'] = '项目接入'
    historical[0]['category'] = 'page'
    for page in historical:
        page['category'] = 'page'
    import frontloom.inventory_identity as identity_rules
    import frontloom.page_analysis as page_analysis
    scan_root = Path(tempfile.mkdtemp(dir=tmp_path))
    shutil.copytree(Path(__file__).resolve().parents[1] / 'frontloom', scan_root / 'frontloom',
                    ignore=shutil.ignore_patterns('data', '__pycache__'))
    source_page = scan_root / 'frontloom' / 'static' / 'index.html'
    source_page.write_text(source_page.read_text().replace('项目接入', '更新项目接入'))
    candidates = page_analysis.reconcile(Index.scan(scan_root), [], Index.scan(scan_root).entries())
    reviews = []
    rescanned = identity_rules.discovered_pages(candidates, historical[:-1], [historical[-1]], reviews)
    for page in rescanned:
        if page['path'] == '/#setup':
            page.pop('category', None)
            page['requires_review'] = True
    reviews.append({'id': 'ambiguous-home', 'candidate': {'title': '工作台首页', 'path': '/'},
                    'matches': ['legacy-home', 'old-home'], 'reason': '存在两份同路径历史档案'})
    conflict = dict(name='历史副本', path=str(root), source={'readable': True}, source_mode='git', writable=False,
                    pages=rescanned + [dict(historical[8], selected=True),
                          dict(id='legacy-home', title='工作台首页', path='/', category='page', selected=False)], artifacts=[], analysis={
                        'scope': 'full', 'inventory_confirmed': True, 'scope_version': 'fixture'},
                    archived_pages=[dict(id='old-root', title='工作台首页', path='/', document='旧简报')],
                    inventory_reviews=reviews, inventory_job={'status': 'ready'})
    records['legacy-conflict'] = conflict
    service.save_projects(records)
    if os.getenv('CHROME_BIN') and shutil.which('node'):
        run_chrome(conflict)
    saved = service.load_projects()[pid]
    originals = [p for p in saved['pages'] if p.get('document_file')]
    assert len(originals) == 7 and len(saved['archived_pages']) == 2
    for page in originals + saved['archived_pages']:
        assert page['document'] == Path(page['document_file']).read_text() == f"旧简报 {page['path']}"


def run_chrome(history_project):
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
                            f'http://127.0.0.1:{sock.getsockname()[1]}', json.dumps(history_project)], check=True, timeout=45)
        finally:
            server.should_exit = True
            thread.join(5)
