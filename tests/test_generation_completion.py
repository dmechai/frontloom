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
