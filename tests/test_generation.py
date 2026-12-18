import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException

from frontloom import app, generation, relay


@pytest.mark.parametrize('failure', [httpx.Response(408), httpx.Response(524), httpx.ReadTimeout('late'),
                                     httpx.ReadError('lost'), relay.RelayStreamInterrupted('partial')])
def test_no_transport_or_stream_replay_in_generation(monkeypatch, failure):
    send = AsyncMock(return_value=failure, side_effect=failure if isinstance(failure, Exception) else None)
    monkeypatch.setattr(app, 'relay_request', send)
    token = generation.current.set(object())
    try:
        with pytest.raises(HTTPException) as caught:
            asyncio.run(relay.chat_with_channel([{'role': 'user', 'content': 'test'}],
                                                ('https://relay.invalid/v1', 'test', 'mock', 'openai')))
        assert caught.value.detail == generation.UNKNOWN
        send.assert_awaited_once()
        assert send.await_args.args[2] == 600
    finally:
        generation.current.reset(token)


@pytest.mark.parametrize('failure', [httpx.Response(404), httpx.ReadTimeout('unknown')])
def test_correction_never_switches_protocol_or_replays_without_job(monkeypatch, failure):
    send = AsyncMock(return_value=failure, side_effect=failure if isinstance(failure, Exception) else None)
    monkeypatch.setattr(app, 'relay_request', send)
    with generation.correction_request(), pytest.raises(HTTPException):
        asyncio.run(relay.chat_with_channel([{'role': 'user', 'content': 'correct'}],
                                            ('https://relay.invalid/v1', 'test', 'mock', 'openai')))
    send.assert_awaited_once()
    assert not generation.no_replay()


@pytest.mark.parametrize('heartbeat', [True, False])
def test_model_total_deadline_closes_stream_without_replay(monkeypatch, heartbeat):
    activity = []
    progress = {}

    class HangingStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            while True:
                if not heartbeat:
                    await asyncio.Event().wait()
                progress.update(stage=str(len(activity)))
                activity.append('heartbeat')
                yield b': keepalive\n\n'
                await asyncio.sleep(.005)

        async def aclose(self):
            activity.append('closed')

    async def respond(request):
        activity.append('POST')
        return httpx.Response(200, headers={'Content-Type':'text/event-stream'}, stream=HangingStream())

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
    monkeypatch.setattr(app.settings, 'isolate_browser_workspaces', False)
    monkeypatch.setattr(generation, 'MODEL_CALL_SECONDS', .08)

    async def check():
        async with asyncio.timeout(1):
            with pytest.raises(TimeoutError):
                async with generation.model_call(progress):
                    await relay.chat_with_channel([{'role':'user', 'content':'test'}],
                                                  ('https://relay.invalid/v1', 'test', 'mock', 'openai'))
        assert not generation.no_replay()
        assert not progress['model_deadlines']
    asyncio.run(check())
    assert activity.count('POST') == 1 and activity[-1] == 'closed'
    assert (activity.count('heartbeat') >= 2) == heartbeat


def test_disconnect_after_only_heartbeat():
    token = generation.current.set(object())
    try:
        parser = relay.RelayEventText('openai')
        parser.feed(': keepalive')
        with pytest.raises(relay.RelayStreamInterrupted):
            parser.text()
    finally:
        generation.current.reset(token)


def test_project_lock_process_loss_and_stale_attempt(tmp_path):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'browser' / 'implementation.json'
    other = tmp_path / 'other' / 'implementation.json'
    options = app.ImplementationPlanInput()
    pages = [dict(id=str(i), title=str(i)) for i in range(7)]
    assert generation.status(path, plan) == {} and not list(tmp_path.iterdir())
    batch = generation.Batch(path, plan, options)
    batch.begin(pages, 'original')
    for index in range(3):
        batch.mark(index, 'sending')
    batch.mark(0, 'checking')
    batch.mark(3, 'failed')
    assert generation.status(path, plan)['status'] == 'running'
    assert not generation.status(path, other)
    for target in (plan, other):
        with pytest.raises(HTTPException):
            generation.Batch(path, target, options)
    batch.lock.close()  # 模拟进程退出，未执行 finish。
    before = path.stat().st_mtime_ns, path.read_bytes()
    state = generation.status(path, plan)
    assert state['status'] == 'interrupted'
    assert state['completed'] == 0
    assert [p['state'] for p in state['pages']] == ['checking', 'unknown', 'unknown', 'failed'] + ['queued']*3
    generation.job_history.code_file(plan).unlink()
    assert generation.status(path, plan) == state  # 会话索引丢失，检查点仍有效。
    retry = app.ImplementationPlanInput(previous_batch=batch.id, confirm_unknown=True)
    with pytest.raises(HTTPException):
        generation.Batch(path, plan, retry)
    retry = app.ImplementationPlanInput(previous_batch=batch.id, failed_only=True, page_ids=['3'])
    next_batch = generation.Batch(generation.batch_path(path.parent, 'a' * 32), plan, retry,
                                  lock_path=path, source_path=path, batch_id='a' * 32)
    try:
        with pytest.raises(HTTPException):
            next_batch.begin(pages, 'changed')
        assert (path.stat().st_mtime_ns, path.read_bytes()) == before
        next_batch.begin([pages[3]], 'selected-basis')
        assert next_batch.data['entries'] == []
        assert [p['id'] for p in next_batch.data['pages']] == ['3']
        with pytest.raises(HTTPException):
            batch.mark(1, 'checking')
        assert json.loads(path.read_bytes())['id'] == batch.id
    finally:
        next_batch.lock.close()
    assert (path.stat().st_mtime_ns, path.read_bytes()) == before
    with pytest.raises(HTTPException):
        generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=batch.id, confirm_unknown=True))




def test_correction_budget_is_shared_and_resumed(tmp_path):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    pages = [dict(id='one', title='one')]
    batch = generation.Batch(path, plan, app.ImplementationPlanInput())
    batch.begin(pages, 'basis')
    assert [batch.reserve_correction() for _ in range(3)] == [True, True, False]
    assert generation.status(path, plan)['correction_requests_remaining'] == 0
    batch.lock.close()

    resumed = generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=batch.id))
    try:
        resumed.begin(pages, 'basis')
        assert resumed.reserve_correction() is False
        assert generation.status(path, plan)['correction_requests_used'] == 2
    finally:
        resumed.lock.close()


def test_correction_budget_disabled_when_auto_repair_is_off(tmp_path):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'plan.json'
    batch = generation.Batch(path, plan, app.ImplementationPlanInput(auto_repair=False))
    try:
        batch.begin([dict(id='one', title='one')], 'basis')
        assert batch.reserve_correction() is False
        assert generation.status(path, plan)['correction_requests_used'] == 0
    finally:
        batch.lock.close()


def test_sealed_independent_page_survives_interruption_but_not_legacy_or_tampering(tmp_path):
    path, plan = tmp_path/'generation.json', tmp_path/'plan.json'
    pages = [dict(id=str(i), title=str(i)) for i in range(3)]
    batch = generation.Batch(path, plan, app.ImplementationPlanInput())
    batch.begin(pages, 'basis')
    for i in range(3):
        batch.mark(i, 'checking')
    batch.checkpoint(dict(index=0, files=['a.html']), 'candidate')
    batch.lock.close()
    data = json.loads(path.read_text())
    data['pages'][1]['state'] = 'saved'
    data['entries'].append(dict(index=1, verified=True, seal=None))
    path.write_text(json.dumps(data))
    snapshot = path.read_bytes(), path.stat().st_mtime_ns
    state = generation.status(path, plan)
    assert state['completed'] == 1 and [p['state'] for p in state['pages']] == ['saved','checking','checking']
    assert (path.read_bytes(), path.stat().st_mtime_ns) == snapshot
    retry = generation.Batch(path, plan, app.ImplementationPlanInput(previous_batch=batch.id))
    try:
        retry.begin(pages, 'basis')
        assert retry.data['entries'] == data['entries'][:1]
        retry.data['entries'][0]['files'] = ['changed.html']
        assert generation.public(retry.data)['completed'] == 0
    finally:
        retry.lock.close()



def test_save_failure_never_advances_progress(tmp_path, monkeypatch):
    path = tmp_path / 'generation.json'
    plan = tmp_path / 'implementation.json'
    batch = generation.Batch(path, plan, app.ImplementationPlanInput())
    try:
        batch.begin([dict(id='one', title='one')], 'basis')
        batch.mark(0, 'checking')
        def fail(*args):
            raise OSError('no space')
        monkeypatch.setattr(generation.project_storage, 'atomic_text', fail)
        with pytest.raises(OSError):
            batch.checkpoint({'index': 0}, 'digest')
        assert not batch.data['entries']
        assert generation.status(path, plan)['completed'] == 0
    finally:
        batch.lock.close()
