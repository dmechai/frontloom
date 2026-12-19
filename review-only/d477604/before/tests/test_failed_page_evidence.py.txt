import asyncio
import json

import httpx
import pytest
from fastapi import HTTPException

from frontloom import app, generation


PID = '713aa79ded01'
TARGETS = ['favorites', 'plan', 'detail', 'walk']
SHARED = {'scripts/site.js': 'const shared = 1;', 'styles/site.css': '.shared { color: red; }'}
PAIR = {'scripts/pair.js': 'const pair = 1;', 'styles/pair.css': '.pair { color: red; }'}


@pytest.mark.parametrize('scenario', ['recover', 'partial', 'no-entry', 'missing-owner', *SHARED, *PAIR, 'edit-script', 'edit-style', 'edit-pair'])
def test_four_failed_pages_with_shared_evidence(tmp_path, monkeypatch, scenario):
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    root = tmp_path / 'site'
    ids = TARGETS + ['check1', 'check2', 'intro']
    titles = ['地点收藏', '行程计划', '路线详情', '步行路线', '检查一', '检查二', '地点介绍']
    pages = [dict(id=i, title=t, path='/' + i, selected=True, document=t,
                  evidence=[name + '：源码' for name in [i + '.html', *SHARED]])
             for i, t in zip(ids, titles)]
    if scenario == 'no-entry':
        pages[0]['path'] = '/unverified'
    pages[0]['evidence'].extend(name + '：源码' for name in PAIR)
    # The other page uses both dependencies but omitted them from its inventory.
    if scenario != 'missing-owner':
        pages[1]['evidence'].extend(name + '：源码' for name in PAIR)
    designs = [dict(id='design-' + i, page_id=i, filename=i + '.png') for i in TARGETS]
    files = {**SHARED, **PAIR, **{i + '.html': f'<main>{i}</main>' for i in ids}}
    for i in TARGETS[:2]:
        files[i + '.html'] += '<link rel="stylesheet" href="styles/pair.css"><script src="scripts/pair.js"></script>'
    owners = app.implementation_source_owners(files, pages)
    expected = TARGETS[:1] if scenario == 'missing-owner' else TARGETS[:2]
    assert all(owners[name] == set(expected) for name in PAIR)
    files.pop(scenario, None)
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    monkeypatch.setattr(app, 'implementation_project', lambda *a, **kw: (dict(pages=pages), root, designs))
    monkeypatch.setattr(app.visual_gate, 'design_images', lambda *a: dict.fromkeys(TARGETS, 'image'))
    parent_path = app.generation_file(PID)
    plan = app.implementation_plan_file(PID)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin(pages, 'original')
    parent.mark(0, 'sending')
    parent.mark(0, 'checking')
    for idx, state in enumerate(['failed'] * 4 + ['checking', 'checking', 'unknown']):
        parent.mark(idx, state)
    parent.lock.close()
    original = parent_path.read_bytes()
    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=TARGETS,
                                          shared_file_policy='page_only', auto_repair=False)
    old_id = 'a' * 32
    old_path = generation.batch_path(parent_path.parent, old_id)
    old = generation.Batch(old_path, plan, options, lock_path=parent_path, source_path=parent_path, batch_id=old_id)
    old.begin(pages[:4], 'old')
    for idx in range(3):
        old.mark(idx, 'failed')
    old.lock.close()
    previous = old_path.read_bytes()
    with pytest.raises(HTTPException) as rejected:
        app.start_batch(PID, options.model_copy(update={'previous_batch': old_id}), ('unused',) * 4)
    assert rejected.value.status_code == 409
    with pytest.raises(HTTPException) as nested:
        generation.Batch(generation.batch_path(parent_path.parent, 'b' * 32), plan,
                         options.model_copy(update={'previous_batch': old_id, 'page_ids': TARGETS[:1]}),
                         lock_path=parent_path, source_path=old_path, batch_id='b' * 32)
    assert nested.value.status_code == 409
    assert list(old_path.parent.glob('*.json')) == [old_path]
    requests = []

    async def respond(messages, channel, *, images=()):
        payload = json.loads(messages[1]['content'])
        requests.append(payload)
        i = payload['target_page']['id']
        name = i + '.html'
        edits = [dict(path=name, old='<main>', new='<main class="new">')]
        if scenario == 'edit-pair' and i == TARGETS[0]:
            edits.append(dict(path='scripts/pair.js', old=PAIR['scripts/pair.js'], new='const pair = 2;'))
        if scenario == 'edit-script':
            edits.append(dict(path='scripts/site.js', old=SHARED['scripts/site.js'], new='const shared = 2;'))
        if scenario == 'edit-style':
            edits.append(dict(path='styles/site.css', old=SHARED['styles/site.css'], new='.shared { color: blue; }'))
        return json.dumps({'edits': edits})

    async def inspect(*args, **kwargs):
        return args[6], dict(status='passed', rounds=0)

    monkeypatch.setattr(app.visual_repair, 'check', inspect)
    if scenario == 'partial':
        async def partial(*args, **kwargs):
            requests.append(app.implementation_page_context.get())
            return httpx.Response(200, json={'status': 'in_progress', 'output': [
                {'type': 'message', 'content': [{'type': 'output_text', 'text': 'partial'}]}]})
        monkeypatch.setattr(app, 'relay_request', partial)
    else:
        monkeypatch.setattr(app, 'chat_with_channel', respond)

    async def run():
        task = app.start_batch(PID, options, ('https://relay.invalid', 'unused', 'mock', 'responses'), direct=True)
        return await task

    if scenario in ('recover', 'missing-owner'):
        asyncio.run(run())
        assert sorted(p['target_page']['id'] for p in requests) == sorted(TARGETS)
        assert set(json.loads(plan.read_text())['files']) == {i + '.html' for i in TARGETS}
    else:
        with pytest.raises(HTTPException) as error:
            asyncio.run(run())
        assert not plan.exists()
        if scenario in SHARED or scenario in PAIR:
            assert error.value.status_code == 422 and scenario in error.value.detail
            assert not requests
        elif scenario == 'no-entry':
            assert error.value.status_code == 422 and not requests
        elif scenario == 'partial':
            assert error.value.detail == generation.UNKNOWN
            assert requests and len(requests) == len(set(requests))
            new_path, = set(old_path.parent.glob('*.json')) - {old_path}
            for page in json.loads(new_path.read_text())['pages']:
                assert page['state'] == ('unknown' if page['id'] in requests else 'queued')
                assert 'received_attempt_id' not in page and 'completed_attempt_id' not in page
        else:
            assert requests and error.value.status_code == 502
            new_path, = set(old_path.parent.glob('*.json')) - {old_path}
            failed = [p for p in json.loads(new_path.read_text())['pages'] if p['state'] == 'failed']
            assert failed and all(p['received_attempt_id'] == p['attempt_id'] for p in failed)
    for payload in requests if scenario != 'partial' else []:
        name = payload['target_page']['id'] + '.html'
        assert payload['target_page']['source_evidence'] == [name]
        assert payload['editable_source_files'] == [name]
        assert set(payload['available_source_files']) == set(payload['current_source_after_previous_page_stages'])
        assert set(payload['read_only_shared_source_files']) == set(payload['available_source_files']) - {name}
        assert payload['current_source_after_previous_page_stages'][name] == files[name]
        for readonly_name in payload['read_only_shared_source_files']:
            assert payload['current_source_after_previous_page_stages'][readonly_name] == files[readonly_name]
        assert [p['page_id'] for p in payload['approved_design_order']] == TARGETS
        assert [p['title'] for p in payload['all_selected_pages_for_context']['pages']] == titles[:4]
    assert old_path.read_bytes() == previous and parent_path.read_bytes() == original
    assert all((root / name).read_text() == text for name, text in files.items())


@pytest.mark.parametrize('history', ['pending', 'complete', 'second-pending', 'legacy-started', 'legacy-receipt', 'saved'])
def test_only_confirmed_parent_failure_can_retry_after_send(tmp_path, history):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    parent = generation.Batch(path, plan, app.ImplementationPlanInput())
    pages = [dict(id=TARGETS[0], title='地点收藏')]
    parent.begin(pages, 'parent')
    parent.mark(0, 'sending')
    if history in ('complete', 'second-pending', 'saved'):
        parent.mark(0, 'checking')
    if history == 'second-pending':
        parent.mark(0, 'sending')
    parent.mark(0, 'failed')
    if history == 'legacy-receipt':
        page = parent.data['pages'][0]
        page['received_attempt_id'] = page['attempt_id']
        parent.save(parent.data)
    if history == 'legacy-started':
        parent.data['pages'][0].pop('attempt_id')
        parent.save(parent.data)
    if history == 'saved':
        parent.save(dict(parent.data, entries=[{'index': 0}]))
    parent.lock.close()
    before = path.read_bytes()
    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=TARGETS[:1])
    child_path = generation.batch_path(tmp_path, 'b' * 32)

    def fork():
        return generation.Batch(child_path, plan, options, lock_path=path, source_path=path, batch_id='b' * 32)

    if history == 'complete':
        child = fork()
        child.begin(pages, 'child')
        child.lock.close()
        assert child.data['pages'][0]['state'] == 'queued'
    else:
        with pytest.raises(HTTPException) as rejected:
            fork()
        assert rejected.value.status_code == 409 and not child_path.exists()
    assert path.read_bytes() == before


@pytest.mark.parametrize('state', ['sending', 'unknown', 'checking', 'failed', 'queued', 'corrupt', 'changed'])
def test_parent_failed_cannot_replay_an_uncertain_or_sent_page(tmp_path, state):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    pages = [dict(id=i, title=i) for i in TARGETS]
    parent = generation.Batch(path, plan, app.ImplementationPlanInput())
    parent.begin(pages, 'parent')
    for i in range(4):
        parent.mark(i, 'failed')
    parent.lock.close()

    def fork(key, selected):
        options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=selected)
        return generation.Batch(generation.batch_path(tmp_path, key * 32), plan, options,
                                lock_path=path, source_path=path, batch_id=key * 32)

    first = fork('a', TARGETS[:1])
    first.begin(pages[:1], 'one')
    if state == 'corrupt':
        first.save(dict(first.data, entries=[None]))
    elif state == 'changed':
        first.save(dict(first.data, source_snapshot='different'))
    else:
        if state in ('sending', 'failed', 'queued'):
            first.mark(0, 'sending')
        first.mark(0, state)
    first.lock.close()
    if state not in ('corrupt', 'changed'):
        other = fork('b', TARGETS[1:])
        other.begin(pages[1:], 'others')
        other.lock.close()
    with pytest.raises(HTTPException) as exc:
        fork('c', TARGETS)
    assert exc.value.status_code == 409
    assert not generation.batch_path(tmp_path, 'c' * 32).exists()


@pytest.mark.parametrize('history', [
    'never-sent', 'complete', 'partial', 'legacy-receipt', 'legacy-started',
    'sending', 'refused', 'refused-then-sending',
])
def test_ordinary_resume_applies_the_same_send_history_rule(tmp_path, history):
    """The ordinary resume entry re-sends what it did not finish.

    It must refuse exactly the pages whose earlier request left no complete
    response, using the same classification as the independent fork, so a page
    cannot be re-sent through this door while the other one blocks it.
    """
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    pages = [dict(id=TARGETS[0], title='地点收藏')]
    parent = generation.Batch(path, plan, app.ImplementationPlanInput())
    parent.begin(pages, 'parent')
    if history != 'never-sent':
        parent.mark(0, 'sending')
    if history == 'complete':
        parent.mark(0, 'checking')
    if history == 'refused':
        parent.mark(0, 'failed', receipt='refused')
    if history == 'refused-then-sending':
        parent.mark(0, 'failed', receipt='refused')
        parent.mark(0, 'sending')
    if history == 'legacy-receipt':
        page = parent.data['pages'][0]
        page['received_attempt_id'] = page['attempt_id']
        parent.save(parent.data)
    if history == 'legacy-started':
        parent.data['pages'][0].pop('attempt_id')
        parent.save(parent.data)
    if history not in ('sending', 'refused-then-sending'):
        parent.mark(0, 'failed')
    parent.lock.close()
    before = path.read_bytes()
    options = app.ImplementationPlanInput(previous_batch=parent.id)

    def resume(**extra):
        return generation.Batch(path, plan, options.model_copy(update=extra))

    resumable = history in ('never-sent', 'complete', 'refused')
    if resumable:
        resume().lock.close()
    else:
        for extra in ({}, {'restart': True, 'confirm_unknown': True}):
            # Neither an explicit restart nor an explicit unknown confirmation
            # may override a page whose earlier response was never proved whole.
            with pytest.raises(HTTPException) as rejected:
                resume(**extra)
            assert rejected.value.status_code == 409
            assert rejected.value.detail == generation.UNKNOWN if history == 'partial' else True
    assert path.read_bytes() == before


@pytest.mark.parametrize('history', ['never-sent', 'complete', 'partial', 'refused', 'legacy-receipt'])
def test_ordinary_resume_never_reuses_an_old_receipt_for_a_new_request(tmp_path, history):
    """A receipt belongs to one attempt and may not carry over to the next.

    After a resume, the new attempt must start without the previous attempt's
    receipt fields, so a later failed request can never look complete.
    """
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    pages = [dict(id=TARGETS[0], title='地点收藏')]
    parent = generation.Batch(path, plan, app.ImplementationPlanInput())
    parent.begin(pages, 'parent')
    if history != 'never-sent':
        parent.mark(0, 'sending')
    if history == 'complete':
        parent.mark(0, 'checking')
    if history == 'refused':
        parent.mark(0, 'failed', receipt='refused')
    if history == 'legacy-receipt':
        page = parent.data['pages'][0]
        page['received_attempt_id'] = page['attempt_id']
        parent.save(parent.data)
    parent.mark(0, 'failed')
    parent.lock.close()
    if history in ('legacy-receipt', 'partial'):
        # Only the received (not the completed) receipt is present, so the old
        # record proves merely that some text arrived: the resume is refused and
        # no new attempt is ever created to inherit that receipt.
        with pytest.raises(HTTPException) as rejected:
            generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=parent.id))
        assert rejected.value.status_code == 409
        return
    batch = generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=parent.id))
    try:
        batch.begin(pages, 'parent')
        batch.mark(0, 'sending')
        page = batch.data['pages'][0]
        assert 'received_attempt_id' not in page
        assert 'completed_attempt_id' not in page
        assert 'refused_attempt_id' not in page
        assert page['attempt_id'] != parent.data['pages'][0].get('attempt_id')
        # A new attempt that then fails without a response is a definite failure.
        batch.mark(0, 'failed', receipt='refused')
        assert generation.send_receipt(batch.data['pages'][0]) == 'refused'
        assert batch.data['pages'][0]['refused_attempt_id'] == page['attempt_id']
    finally:
        batch.lock.close()
    # Written under the lock, so the reload above sees the new attempt only.
    resumed = generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=batch.id))
    resumed.lock.close()


@pytest.mark.parametrize('history', ['complete', 'refused', 'partial'])
def test_validation_failure_after_a_complete_response_is_not_unknown(history):
    """A page whose response arrived in full is a known failure, not unknown.

    The distinction the task requires: a locally rejected proposal after a
    complete response keeps its complete receipt and stays retryable, while a
    partial or missing response must read as an unknown result and block resends.
    """
    page = dict(id='page', title='t')
    if history == 'complete':
        data = dict(page, state='failed', attempt_id='a' * 32, started=1.0,
                    received_attempt_id='a' * 32, completed_attempt_id='a' * 32)
        assert generation.send_receipt(data) == 'complete'
        assert generation.public(dict(id='b' * 32, pages=[data], basis='basis', policy='include_shared',
                                      auto=True, entries=[]))['pages'][0]['state'] == 'failed'
    elif history == 'refused':
        data = dict(page, state='failed', attempt_id='a' * 32, started=1.0, refused_attempt_id='a' * 32)
        assert generation.send_receipt(data) == 'refused'
        assert generation.public(dict(id='b' * 32, pages=[data], basis='basis', policy='include_shared',
                                      auto=True, entries=[]))['pages'][0]['state'] == 'failed'
    else:
        data = dict(page, state='failed', attempt_id='a' * 32, started=1.0,
                    received_attempt_id='a' * 32)
        assert generation.send_receipt(data) == 'unproven'
        # A page that went out without a complete response reads as unknown, so
        # no entry may re-send it and the batch reports an uncertain result.
        view = generation.public(dict(id='b' * 32, pages=[data], basis='basis', policy='include_shared',
                                      auto=True, entries=[]))
        assert view['pages'][0]['state'] == 'unknown'
        assert view['uncertain'] is True
