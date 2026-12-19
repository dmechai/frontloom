import asyncio
import json

import httpx
import pytest
from fastapi import HTTPException

from frontloom import app, generation, relay


@pytest.mark.parametrize('stream', [False, True])
@pytest.mark.parametrize('protocol,reason,complete', [
    ('responses', 'completed', True), ('responses', 'in_progress', False),
    ('responses', 'incomplete', False), ('responses', None, False),
    ('openai', 'stop', True), ('openai', 'length', False), ('openai', None, False),
    ('anthropic', 'end_turn', True), ('anthropic', 'max_tokens', False), ('anthropic', None, False),
    ('gemini', 'STOP', True), ('gemini', 'MAX_TOKENS', False), ('gemini', None, False),
])
def test_generation_needs_protocol_completion(monkeypatch, protocol, reason, complete, stream):
    text = 'complete' if complete else 'partial'
    if protocol == 'responses':
        body = dict(status=reason, output=[dict(type='message', content=[dict(type='output_text', text=text)])])
        events = [dict(type='response.output_text.delta', delta=text)]
        if reason:
            events.append(dict(type='response.completed', response=body))
    elif protocol == 'openai':
        body = dict(choices=[dict(message=dict(content=text), finish_reason=reason)])
        events = [dict(choices=[dict(delta=dict(content=text), finish_reason=reason)])]
    elif protocol == 'anthropic':
        body = dict(content=[dict(type='text', text=text)], stop_reason=reason)
        events = [dict(type='content_block_delta', delta=dict(type='text_delta', text=text)),
                  dict(type='message_delta', delta=dict(stop_reason=reason)), dict(type='message_stop')]
    else:
        body = dict(candidates=[dict(content=dict(parts=[dict(text=text)]), finishReason=reason)])
        events = [body]
    calls = []

    async def respond(request):
        calls.append(request.method)
        if stream:
            data = ''.join('data: ' + json.dumps(e) + '\n\n' for e in events) + 'data: [DONE]\n\n'
            return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=data)
        return httpx.Response(200, json=body)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
    monkeypatch.setattr(app.settings, 'isolate_browser_workspaces', False)

    async def run():
        async with generation.model_call({}):
            return await relay.chat_with_channel([dict(role='system', content='test'), dict(role='user', content='test')],
                                                 ('https://relay.invalid/v1', 'test', 'mock', protocol))

    if complete:
        assert asyncio.run(run()) == text
    else:
        with pytest.raises(HTTPException) as error:
            asyncio.run(run())
        assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


def chat_body(protocol, text, reason):
    """A non-stream payload for one protocol."""
    if protocol == 'responses':
        return dict(status=reason, output=[dict(type='message', content=[dict(type='output_text', text=text)])])
    if protocol == 'openai':
        return dict(choices=[dict(message=dict(content=text), finish_reason=reason)])
    if protocol == 'anthropic':
        return dict(content=[dict(type='text', text=text)], stop_reason=reason)
    return dict(candidates=[dict(content=dict(parts=[dict(text=text)]), finishReason=reason)])


FINISH = {'responses': 'completed', 'openai': 'stop', 'anthropic': 'end_turn', 'gemini': 'STOP'}
TRUNCATED = {'responses': 'incomplete', 'openai': 'length', 'anthropic': 'max_tokens', 'gemini': 'MAX_TOKENS'}


def stream_events(protocol, text, reason, *, terminal=True):
    """Incremental events that deliver `text` and a terminal event with `reason`."""
    if protocol == 'responses':
        events = [dict(type='response.output_text.delta', delta=text)]
        if terminal:
            events.append(dict(type='response.completed', response=chat_body('responses', text, reason)))
        return events
    if protocol == 'openai':
        events = [dict(choices=[dict(delta=dict(content=text))])]
        if terminal:
            events.append(dict(choices=[dict(finish_reason=reason)]))
        return events
    if protocol == 'anthropic':
        events = [dict(type='content_block_delta', delta=dict(type='text_delta', text=text))]
        if terminal:
            events += [dict(type='message_delta', delta=dict(stop_reason=reason)), dict(type='message_stop')]
        return events
    return [dict(candidates=[dict(content=dict(parts=[dict(text=text)]), finishReason=reason if terminal else None)])]


def run_channel(monkeypatch, protocol, events=None, body=None):
    calls = []

    async def respond(request):
        calls.append(request.method)
        if events is not None:
            data = ''.join('data: ' + json.dumps(e) + '\n\n' for e in events) + 'data: [DONE]\n\n'
            return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=data)
        return httpx.Response(200, json=body)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
    monkeypatch.setattr(app.settings, 'isolate_browser_workspaces', False)

    async def run():
        async with generation.model_call({}):
            return await relay.chat_with_channel([dict(role='system', content='s'), dict(role='user', content='u')],
                                                 ('https://relay.invalid/v1', 'test', 'mock', protocol))
    return run, calls


def test_stream_missing_segment_never_earns_a_complete_receipt(monkeypatch):
    # The exact #312 counterexample. Only the responses protocol publishes the
    # authoritative body in its terminal event; openai, anthropic and gemini
    # terminal chunks carry no body, so their equivalent case is the truncated
    # finish-reason test below, which every protocol is held to.
    events = [dict(type='response.output_text.delta', delta='part'),
              dict(type='response.completed', response=chat_body('responses', 'part-rest', 'completed'))]
    run, calls = run_channel(monkeypatch, 'responses', events=events)
    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


@pytest.mark.parametrize('protocol', list(FINISH))
def test_stream_matching_terminal_body_earns_a_complete_receipt(monkeypatch, protocol):
    # The counterpart of the guard: a stream whose delivered text equals the
    # declared body still succeeds, so the fix cannot pass by refusing everything.
    run, calls = run_channel(monkeypatch, protocol,
                             events=stream_events(protocol, 'whole', FINISH[protocol]))
    assert asyncio.run(run()) == 'whole'
    assert calls == ['POST']


@pytest.mark.parametrize('protocol', list(FINISH))
def test_stream_without_terminal_event_after_text_is_unknown(monkeypatch, protocol):
    run, calls = run_channel(monkeypatch, protocol,
                             events=stream_events(protocol, 'part', None, terminal=False))
    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


@pytest.mark.parametrize('protocol', list(TRUNCATED))
def test_stream_partial_text_under_a_truncated_terminal_event_is_unknown(monkeypatch, protocol):
    # A truncation reason still terminates the stream, so only the reason keeps
    # this from being accepted as a complete response.
    run, calls = run_channel(monkeypatch, protocol,
                             events=stream_events(protocol, 'part', TRUNCATED[protocol]))
    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


def test_responses_stream_partial_text_under_in_progress_is_unknown(monkeypatch):
    # HTTP 200 plus a terminal event, but the body is an in_progress draft.
    events = [dict(type='response.output_text.delta', delta='part'),
              dict(type='response.completed', response=chat_body('responses', 'part', 'in_progress'))]
    run, calls = run_channel(monkeypatch, 'responses', events=events)
    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


@pytest.mark.parametrize('protocol', list(TRUNCATED))
def test_non_stream_truncated_payload_stays_unknown(monkeypatch, protocol):
    run, calls = run_channel(monkeypatch, protocol,
                             body=chat_body(protocol, 'partial', TRUNCATED[protocol]))
    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.detail == generation.UNKNOWN
    assert calls == ['POST']


def test_settled_response_keeps_body_when_reasoning_is_present():
    # A reasoning item may sit beside the message; it is not body text and must
    # neither replace nor pad the body that the receipt is checked against.
    result = dict(status='completed', incomplete_details=None, error=None, output=[
        dict(type='reasoning', summary=[dict(type='summary_text', text='thinking')]),
        dict(type='message', content=[dict(type='output_text', text='body')], status='completed'),
    ])
    assert relay.settled_response(result) == 'body'
    # A finished response with no body text cannot prove a non-empty response.
    assert relay.settled_response(dict(status='completed', incomplete_details=None, error=None,
                                       output=[dict(type='reasoning', summary=[]) ])) == ''
    # An incomplete or failed payload proves nothing at all.
    assert relay.settled_response(dict(status='incomplete', incomplete_details={'reason': 'max_output_tokens'},
                                       output=[dict(type='message', content=[dict(type='output_text', text='body')])])) is None
