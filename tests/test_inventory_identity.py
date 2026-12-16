import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from frontloom import app as api, page_analysis, inventory_identity as identity
from frontloom.source_index import Index


@pytest.fixture
def site(tmp_path, monkeypatch):
    root = tmp_path / 'site'
    root.mkdir()
    monkeypatch.setattr(api.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(api.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(api, 'INVENTORY_REQUEST_LIMIT', asyncio.Semaphore(3))
    pages = []
    for i, name in enumerate('abcde', 1):
        (root / name).mkdir()
        (root / name / 'index.html').write_text(f'<title>{i}</title><main>content {name}</main>')
        pages.append(dict(id=name, title=name, path=f'/{name}', selected=name != 'c',
                          document=f'brief-{name}', design_notes=name, analysis_status='ready',
                          source_fingerprint='old', name_history=None, panelId=None))
    project = dict(path=str(root), pages=pages, archived_pages=None, inventory_reviews=None,
                   artifacts=[dict(id=str(i), page_ids=['c', 'b'], page_id='c', approved=True) for i in range(51)],
                   analysis=dict(inventory_confirmed=True, scope_version='v', scope='full', on_demand=True,
                                 confirmed_page_ids=list('abde'), image_plan=[{'page_ids': ['a', 'b']}]),
                   inventory_skipped_panels=[dict(path='/old', reason='note')])
    api.save_projects({'p': project})
    return root, api.project_record('p')


def decision(action, version='v', **params):
    return api.InventoryDecision(action=action, scope_version=version, **params)


def test_keep_name_ignores_only_the_reviewed_suggestion(site):
    root, before = site
    index = Index.scan(root)
    candidates = page_analysis.reconcile(index, [], index.entries())
    api.publish_candidates('p', candidates, [], 'v', deep=True)
    version = api.project_record('p')['analysis']['scope_version']
    with pytest.raises(HTTPException, match='建议名称'):
        api.save_inventory_decision('p', decision('keep_name', version, page_id='c', suggested_title='4'))
    api.save_inventory_decision('p', decision('keep_name', version, page_id='c', suggested_title='3'))
    version = api.project_record('p')['analysis']['scope_version']
    api.publish_candidates('p', candidates, [], version, deep=True)
    saved = api.project_record('p')
    page = saved['pages'][2]
    assert page['title'] == 'c' and 'suggested_title' not in page
    assert page['document'] == 'brief-c' and saved['artifacts'] == before['artifacts']
    assert api.identity_rules.suggested(page, '新标题') == {'suggested_title': '新标题'}


def test_deep_rename_and_adopt_keeps_id_history_and_approvals(site):
    root, before = site
    index = Index.scan(root)
    candidates = page_analysis.reconcile(index, [], index.entries())
    api.publish_candidates('p', list(reversed(candidates)), [], 'v', deep=True)
    saved = api.project_record('p')
    for i, p in enumerate(saved['pages'], 1):
        assert p['id'] == p['title'] == 'abcde'[i-1]
        assert p['suggested_title'] == str(i)
    version = saved['analysis']['scope_version']
    api.save_inventory_decision('p', decision('adopt', version, page_id='c', suggested_title='3'))
    saved = api.project_record('p')
    page = saved['pages'][2]
    assert page['title'] == '3' and page['name_history'] == ['c'] and 'suggested_title' not in page
    assert page['document'] == 'brief-c' and saved['artifacts'] == before['artifacts']
    with pytest.raises(HTTPException, match='范围'):
        api.publish_candidates('p', candidates, [], 'v', deep=True)


def test_archived_and_duplicate_stable_keys_never_reissued(site):
    root, before = site
    record = before['pages'].pop(2) | {'stable_key': 'same'}
    before['archived_pages'] = [record, record | {'id': 'past'}]
    api.save_projects({'p': before})
    candidate = dict(path='/c', title='3', stable_key='same')
    for _ in range(3):
        version = api.project_record('p')['analysis']['scope_version']
        api.publish_candidates('p', [candidate], [], version, deep=True)
        saved = api.project_record('p')
        assert saved['pages'] == before['pages']
        assert {p['id'] for p in saved['archived_pages']} == {'c', 'past'}
        assert saved['inventory_reviews'][0]['matches'] == ['c', 'past']
    assert identity.merge_discovered_pages([candidate], [], archived=saved['archived_pages']) == []
    api.save_inventory_decision('p', decision('restore', saved['analysis']['scope_version'], page_id='c'))
    assert api.project_record('p')['pages'][-1]['document'] == 'brief-c'


def test_conflicting_evidence_and_multiple_claims_do_not_merge():
    page = dict(id='c', title='same', path='/c', sources=['a'], stable_key='same')
    for rows in ([page, page | {'path': '/x'}], [page | {'sources': ['b']}],
                 [page | {'panelId': 'foo'}], [page | {'path': '/different'}]):
        reviews = []
        assert not identity.discovered_pages(rows, [page], reviews=reviews)
        assert len(reviews) == len(rows)
    manual = dict(id='m', path=None, title='same', priority='manual')
    assert identity.discovered_pages([dict(path='/', title='same')], [manual])[0]['id'] != 'm'


def test_unnamed_subviews_require_review(tmp_path):
    (tmp_path / 'index.html').write_text('<main>首页</main><dialog id="rawDialog"></dialog>'
                                         '<p role="alert" id="errorBox" aria-label="internalError"></p>')
    index = Index.scan(tmp_path)
    children = list(identity.subviews(index, index.entries()))
    reviews = []
    assert not identity.discovered_pages(children, [], reviews=reviews)
    assert {r['candidate']['title'] for r in reviews} == {'用途待核对的弹窗', '用途待核对的状态'}


def test_classification_routes_navigation_subviews_and_actions(tmp_path):
    (tmp_path / 'index.html').write_text('''<title>Home</title><main>
        <a href="#setup" data-inventory-route="Setup">Setup</a>
        <a href="#helpGuide" data-inventory-route="Guide">Help</a>
        <details id="setupGuide">Info</details><dialog id="edit">Edit</dialog>
        <div id="empty" data-inventory-state>No records</div>
        <a href="/?download=true">Business</a></main>''')
    idx = Index.scan(tmp_path)
    paths = ['/?approved_only=false', '/#setupGuide', '/?download=true', '/?view=orders', '/#/customer', '/?sort=date']
    skipped = []
    rows = page_analysis.reconcile(idx, [dict(path=p, title=p, sources=['index.html']) for p in paths],
                                   idx.entries(), skipped=skipped)
    api.enrich_inventory(idx, {'pages': []}, rows, skipped)
    groups = {p['path']: p['category'] for p in rows}
    assert {p['path']: p['kind'] for p in skipped} == {'/?approved_only=false': 'action', '/#setupGuide': 'anchor'}
    assert all(groups[path] == 'page' for path in ['/', '/#setup', '/#helpGuide', *paths[2:5]])
    assert groups['/#edit'] == 'dialog' and groups['/#empty'] == groups['/?sort=date'] == 'state'


def test_only_refresh_c_preview_and_apply(site, monkeypatch):
    _, before = site
    requests = []

    async def chat(messages, request):
        body = json.loads(messages[1]['content'])
        requests.append(body)
        assert 'task' not in body  # Cached source facts must not inherit page-specific semantics.
        assert {chunk['path'] for chunk in body['chunks']} == {'c/index.html'}
        return json.dumps({'observations': [{'ref': chunk['ref'], 'purpose': 'new c'} for chunk in body['chunks']]})

    monkeypatch.setattr(api, 'chat', chat)
    action = decision('refresh', page_id='c')
    asyncio.run(api.inventory_decision('p', action, SimpleNamespace(headers={})))
    pending = api.project_record('p')
    assert len(requests) == 1 and pending['pages'] == before['pages']
    review, = pending['inventory_reviews']
    apply = decision('apply', page_id='c', review_id=review['id'])
    asyncio.run(api.inventory_decision('p', apply, None))
    saved = api.project_record('p')
    page = saved['pages'][2]
    assert page['purpose'] == 'new c' and page['suggested_title'] == '3'
    assert page['document_stale'] and page['document'] == 'brief-c' and not page['selected']
    assert page['title'] == page['id'] == 'c'
    for i in [0, 1, 3, 4]:
        assert saved['pages'][i] == before['pages'][i]
    for field in ['analysis', 'artifacts', 'inventory_skipped_panels']:
        assert saved[field] == before[field]
    with pytest.raises(HTTPException):
        api.save_inventory_decision('p', apply)


def test_existing_duplicate_archive_can_be_explicitly_restored_without_relinking(site):
    root, before = site
    archived = before['pages'][2] | {'id': 'other', 'document': 'other brief'}
    before['archived_pages'] = [archived]
    api.save_projects({'p': before})
    candidate = dict(title='3', path='/c', stable_key='new')
    api.publish_candidates('p', [candidate], [], 'v', deep=True)
    saved = api.project_record('p')
    assert saved['pages'] == before['pages']
    assert saved['inventory_reviews'][0]['matches'] == ['c', 'other']
    version = saved['analysis']['scope_version']
    api.save_inventory_decision('p', decision('replace', version, page_id='other', review_id='c'))
    api.publish_candidates('p', [candidate], [], version, deep=True)
    saved = api.project_record('p')
    assert not saved['inventory_reviews']
    assert saved['archived_pages'][0]['id'] == 'c' and saved['archived_pages'][0]['document'] == 'brief-c'
    assert saved['pages'][-1]['id'] == 'other' and saved['pages'][-1]['document'] == 'other brief'
    assert saved['artifacts'] == before['artifacts']


def test_manual_match_preserves_id_and_route_history(site):
    _, before = site
    api.publish_candidates('p', [dict(title='3', path='/moved', stable_key='new')], [], 'v', deep=True)
    saved = api.project_record('p')
    assert saved['pages'] == before['pages']
    review, = saved['inventory_reviews']
    api.save_inventory_decision('p', decision('match', saved['analysis']['scope_version'], page_id='c', review_id=review['id']))
    page = api.project_record('p')['pages'][2]
    assert page['id'] == page['title'] == 'c' and page['suggested_title'] == '3'
    assert page['previous_paths'] == ['/c'] and page['path'] == '/moved'
    assert page['document_stale'] and page['document'] == 'brief-c'


def test_scope_changed_during_refresh(site, monkeypatch):
    _, before = site

    async def chat(messages, request):
        api.store('p', {'analysis': before['analysis'] | {'scope_version': 'changed'}})
        return json.dumps({'observations': [{'ref': c['ref'], 'purpose': 'ignore'}
                                           for c in json.loads(messages[1]['content'])['chunks']]})

    monkeypatch.setattr(api, 'chat', chat)
    with pytest.raises(HTTPException) as err:
        asyncio.run(api.inventory_decision('p', decision('refresh', page_id='c'), SimpleNamespace(headers={})))
    assert err.value.status_code == 409
    assert api.project_record('p')['pages'] == before['pages']
    assert not api.project_record('p')['inventory_reviews']
    with pytest.raises(HTTPException):
        api.confirm_scope('p', api.InventoryScopeInput(scope_version='v', selected_page_ids=['c']), None)


def test_single_lookup_keeps_all_other_state(site):
    _, before = site
    api.publish_candidates('p', [dict(title='3', path='/moved')], [{'path': '/a'}], 'v', deep=True, scope='single')
    after = api.project_record('p')
    assert after['inventory_reviews'][0]['candidate']['title'] == '3'
    after['inventory_reviews'] = None
    assert after == before


def test_get_legacy_analysis_without_writing(site):
    _, before = site
    before['analysis']['pages'] = before.pop('pages')
    api.save_projects({'p': before})
    path = api.projects_file()
    snapshot = path.read_bytes(), path.stat().st_mtime_ns
    assert len(api.get_project('p')['artifacts']) == 51
    assert len(api.get_project('p')['pages']) == 5
    assert snapshot == (path.read_bytes(), path.stat().st_mtime_ns)
