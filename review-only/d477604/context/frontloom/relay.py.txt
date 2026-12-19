"""模型通道、请求重试、流式响应解析与调用计时。"""
from __future__ import annotations

import asyncio
import time
import ipaddress
import json
import re
import socket
from datetime import datetime, timezone
from typing import Any, Literal
from urllib.parse import quote, urlparse
import httpx
from fastapi import HTTPException, Request
from . import generation, run_logs

# 在调用时读取应用绑定，保留运行时替换的配置、上下文与回调。


def relay_addresses(raw: str) -> list[str]:
    from .app import settings

    try:
        parsed = urlparse(raw)
        host, port = parsed.hostname, parsed.port
    except ValueError as exc:
        raise HTTPException(422, "Invalid relay endpoint.") from exc
    if parsed.scheme not in {"http", "https"} or not host or "@" in parsed.netloc:
        raise HTTPException(422, "Enter an http or https relay endpoint, for example https://api.example.com/v1.")
    if parsed.scheme == "http" and not settings.allow_private_relay:
        raise HTTPException(422, "The relay endpoint must use https.")
    try:
        addresses = socket.getaddrinfo(host, port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise HTTPException(422, "The relay endpoint host could not be resolved.") from exc
    ips = [ipaddress.ip_address(address[4][0]) for address in addresses]
    if not settings.allow_private_relay and any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
        raise HTTPException(422, "The relay endpoint resolves to a private address, which this deployment blocks.")
    return list(dict.fromkeys(str(ip) for ip in sorted(ips, key=lambda ip: ip.version)))


def relay_base(raw: str) -> str:
    from .app import relay_addresses

    raw = raw.strip().rstrip("/")
    relay_addresses(raw)
    return raw


def _valid_key(raw: str) -> str:
    key = raw.strip()
    if not re.fullmatch(r"[!-~]{1,500}", key):
        raise HTTPException(400, "Invalid API key format.")
    return key


def browser_channel(request: Request | None, capability: Literal["text", "image"]) -> tuple[str, str, str, str] | None:
    """Read a per-browser relay from headers for one capability.

    Text and image relays are independent, so a relay can point at one endpoint
    (for example a text-only relay) while images go through another. Returns None
    when the browser left this capability blank so the server default applies.
    """
    from .app import settings

    if request is None or not settings.allow_browser_channel:
        return None
    prefix = "text" if capability == "text" else "image"
    base = request.headers.get(f"x-frontloom-{prefix}-base-url", "").strip()
    key = request.headers.get(f"x-frontloom-{prefix}-key", "").strip()
    if not base and not key:
        # Fall back to the legacy single-relay headers if only those were sent.
        base = request.headers.get("x-frontloom-base-url", "").strip()
        key = request.headers.get("x-frontloom-key", "").strip()
    if not base and not key:
        return None
    if not base or not key:
        label = "text relay" if capability == "text" else "image relay"
        raise HTTPException(422, f"Fill in both the endpoint and the API key for the {label}.")
    if capability == "text":
        model = (request.headers.get("x-frontloom-text-model") or settings.model_name).strip()[:120]
    else:
        model = (request.headers.get("x-frontloom-image-model") or settings.image_model).strip()[:120]
    protocol = request.headers.get(f"x-frontloom-{prefix}-protocol", "openai")
    protocols = {"openai", "gemini"}
    if capability == "text":
        protocols.update({"responses", "anthropic"})
    if protocol not in protocols:
        raise HTTPException(422, "Unsupported relay protocol.")
    return relay_base(base), _valid_key(key), model, protocol


ChannelConfig = tuple[str, str, str, str]


def channel(request: Request | None, capability: Literal["text", "image"]) -> ChannelConfig:
    from .app import settings

    selected = browser_channel(request, capability)
    if selected:
        return selected
    model = settings.image_model if capability == "image" else settings.model_name
    base_url = settings.image_model_base_url if capability == "image" else settings.model_base_url
    api_key = settings.image_model_api_key if capability == "image" else settings.model_api_key
    return base_url.rstrip("/"), api_key, model, "openai"


def versioned_base(base: str, version: str) -> str:
    return base if urlparse(base).path.rstrip("/") else f"{base}/{version}"


def gemini_url(base: str, model: str) -> str:
    model_id = quote(model.removeprefix("models/"), safe="")
    return f"{versioned_base(base, 'v1beta')}/models/{model_id}:generateContent"


async def relay_request(method: str, url: str, timeout: int, *, validate_destination: bool = False, check_status: bool = True, raw_transport_errors: bool = False, stream_protocol: str | None = None, **kwargs: Any) -> httpx.Response:
    from .app import run_span, send_relay

    parent = run_logs.active.get()
    if parent is not None and method == 'POST':
        prompt = kwargs.get('json', kwargs.get('data'))
        with run_span(parent['task_type'], parent['project_id'], 'relay', model=parent['model'],
                      page_id=parent.get('page_id'), prompt=prompt) as row:
            with run_logs.measure('model_ms'):
                response = await send_relay(method, url, timeout, validate_destination, raw_transport_errors, kwargs, stream_protocol)
            text = response.extensions.get('frontloom_streamed_text')
            if text is None and response.is_stream_consumed:
                text = response.text
            row.update(response=text, http_status=response.status_code)
            if not response.is_success:
                row.update(error=f'HTTP {response.status_code}', error_type='HTTPStatusError')
            if check_status:
                check_relay_response(response)
            return response
    response = await send_relay(method, url, timeout, validate_destination, raw_transport_errors, kwargs, stream_protocol)
    if check_status:
        check_relay_response(response)
    return response


async def send_relay(method, url, timeout, validate_destination, raw_transport_errors, kwargs, stream_protocol=None):
    from .app import (
        implementation_attempt, implementation_log, implementation_page_context,
        implementation_request_number, implementation_task_context, relay_addresses, settings,
    )

    if validate_destination or settings.isolate_browser_workspaces:
        addresses = await asyncio.to_thread(relay_addresses, url)
        origin = httpx.URL(url)
        url = str(origin.copy_with(host=addresses[0]))
        # Use the validated address for the connection and the original hostname for TLS and HTTP.
        kwargs["headers"] = {**kwargs.get("headers", {}), "Host": origin.netloc.decode("ascii")}
        kwargs["extensions"] = {"sni_hostname": origin.raw_host.decode("ascii")}
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
            if stream_protocol is None:
                return await client.request(method, url, **kwargs)
            kwargs["headers"] = {**kwargs.get("headers", {}), "Accept": "text/event-stream, application/json"}
            tracked = implementation_task_context.get() and implementation_page_context.get()
            timing = dict(attempt=implementation_attempt.get(), request_attempt=implementation_request_number.get() + 1,
                          headers_ms=None, first_event_ms=None, http_status=None)
            if tracked:
                implementation_request_number.set(timing['request_attempt'])
            started = time.monotonic()
            try:
                async with client.stream(method, url, **kwargs) as response:
                    if tracked:
                        timing.update(headers_ms=round((time.monotonic() - started) * 1000), http_status=response.status_code)
                        implementation_log('model_response_headers', **timing)
                    if response.is_success and "text/event-stream" in response.headers.get("content-type", "").lower():
                        if tracked:
                            implementation_log('model_stream_opened', **timing)
                        parser = RelayEventText(stream_protocol)
                        async for line in response.aiter_lines():
                            generation.check_model_deadline()
                            if tracked and timing['first_event_ms'] is None and line.startswith('data:') and line[5:].strip():
                                timing['first_event_ms'] = round((time.monotonic() - started) * 1000)
                                implementation_log('model_first_event', **timing)
                            parser.feed(line)
                            if parser.finished:
                                break
                        # Gemini may signal completion by clean EOF without finishReason.
                        response.extensions["frontloom_streamed_text"] = parser.text(require_completion=stream_protocol != 'gemini')
                        response.extensions['frontloom_complete'] = parser.complete

                    elif response.status_code not in {502, 503, 504, 524}:
                        # Keep JSON responses and protocol-fallback error details readable.
                        await response.aread()
                    return response
            finally:
                if tracked:
                    implementation_log('model_stream_timing', **timing, elapsed_ms=round((time.monotonic() - started) * 1000))
    except httpx.TimeoutException as exc:
        if raw_transport_errors:
            raise
        raise HTTPException(504, "连接模型中继超时。") from exc
    except httpx.RequestError as exc:
        if raw_transport_errors:
            raise
        raise HTTPException(504, "模型中继连接失败，请检查网络和服务状态。") from exc


def check_relay_response(response: httpx.Response) -> None:
    if response.status_code in {504, 524}:
        raise HTTPException(504, f"模型中继等待上游响应超时（HTTP {response.status_code}）。请重试，或在模型设置中换用响应更快的兼容模型。")
    if not response.is_success:
        status = 422 if 400 <= response.status_code < 500 else 502
        raise HTTPException(status, f"The upstream relay returned HTTP {response.status_code}. Check the API Key, endpoint and protocol.")


async def list_models(capability: Literal["text", "image"], request: Request) -> dict[str, list[str]]:
    from .app import relay_request

    selected = browser_channel(request, capability)
    if selected is None:
        raise HTTPException(422, "Enter the relay endpoint and API key first.")
    base, key, _, protocol = selected
    root = re.sub(r"/v1(?:beta)?$", "", base)
    formats = ["gemini", "openai"] if base.endswith("/v1beta") or protocol == "gemini" else ["openai", "gemini"]
    if protocol == "anthropic":
        formats.insert(0, "anthropic")
    credentials = {
        "openai": {"Authorization": f"Bearer {key}"},
        "gemini": {"x-goog-api-key": key},
        "anthropic": {"x-api-key": key, "anthropic-version": "2023-06-01"},
    }
    errors = []
    empty = False
    for format_name in formats:
        gemini = format_name == "gemini"
        version = "v1beta" if gemini else "v1"
        try:
            response = await relay_request("GET", f"{root}/{version}/models", 12, headers=credentials[format_name], validate_destination=True)
            records = response.json()["models" if gemini else "data"]
            key_name = "name" if gemini else "id"
            if not isinstance(records, list):
                raise TypeError
            names = {item[key_name] for item in records if isinstance(item, dict) and isinstance(item.get(key_name), str) and item[key_name]}
            if gemini:
                names = {name.removeprefix("models/") for name in names}
            if names:
                return {"models": sorted(names)}
            empty = True
        except HTTPException as exc:
            errors.append(exc)
        except (ValueError, KeyError, TypeError):
            errors.append(HTTPException(422, "The upstream relay returned an invalid model list."))
    if empty:
        return {"models": []}
    raise errors[0]


def needs_responses_endpoint(response: httpx.Response) -> bool:
    if response.status_code in {404, 405, 501}:
        return True
    if response.status_code not in {400, 422}:
        return False
    message = response.text[:4000].lower()
    return "/responses" in message and any(term in message for term in ("use", "supported", "only", "require"))


class RelayStreamInterrupted(HTTPException):
    def __init__(self, detail: str):
        super().__init__(502, f"上游中继中断了模型生成：{detail}")


def completed_response(result):
    return (result.get('status') == 'completed' and result.get('error') is None
            and result.get('incomplete_details') is None
            and all(item.get('status', 'completed') == 'completed' for item in result.get('output', [])))


def completed_reason(protocol, reason):
    return reason in {'openai': ('stop',), 'gemini': ('STOP',),
                      'anthropic': ('end_turn', 'stop_sequence')}.get(protocol, ())


def settled_text(value):
    """Extract the authoritative text an upstream declares in a terminal payload."""
    if isinstance(value, str):
        return value
    parts: list[str] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        kind = item.get('type')
        if kind == 'reasoning':
            # Reasoning summaries are not body text, so they are not collected here.
            continue
        if kind in ('message', 'output_text') or 'content' in item:
            for part in item.get('content') or []:
                if isinstance(part, dict) and part.get('type') == 'output_text':
                    parts.append(part.get('text') or '')
        elif isinstance(item.get('text'), str):
            parts.append(item['text'])
    return ''.join(parts)


def settled_response(result):
    """Return the text a terminal responses payload proves, or None.

    Only the responses protocol publishes the authoritative body in its terminal
    event; chat-completion, anthropic and gemini terminal chunks carry none, so
    they are judged by finish reason alone.
    """
    if not isinstance(result, dict) or not completed_response(result):
        return None
    output = result.get('output')
    if not isinstance(output, list) or not output:
        return None
    return settled_text(output)


class RelayEventText:
    def __init__(self, protocol: str):
        self.protocol = protocol
        self.chunks: list[str] = []
        self.finished = False
        self.complete = False
        self.stop_reason = None
        # Every terminal payload that declares the authoritative text, in arrival order.
        self.declared: list[str] = []

    def feed(self, line: str) -> None:
        from .app import implementation_end_reason
        if not line.startswith("data:"):
            return
        data = line[5:].strip()
        if data == "[DONE]":
            self.finished = True
            return
        if not data:
            return
        try:
            event = json.loads(data)
        except json.JSONDecodeError as exc:
            if any(self.chunks):
                raise RelayStreamInterrupted("收到部分内容后，事件数据不完整。") from exc
            raise
        event_error = event.get("error")
        if event.get("type") in {"response.failed", "response.incomplete"}:
            event_error = event_error or event.get("response", {}).get("error") or event.get("response", {}).get("incomplete_details")
        if event_error or event.get("type") == "error":
            detail = event_error.get("message") if isinstance(event_error, dict) else str(event_error or event.get("message") or "unknown upstream error")
            code = event_error.get("code") if isinstance(event_error, dict) else None
            suffix = f" ({code})" if code else ""
            raise RelayStreamInterrupted(f"{(detail or 'unknown upstream error')[:500]}{suffix}")
        if generation.no_replay() and event.get('type') in ('response.failed', 'response.incomplete'):
            raise RelayStreamInterrupted('模型未完整结束。')
        if event.get("type") in {"response.completed", "message_stop"}:
            self.finished = True
            if self.protocol == 'responses' and event['type'] == 'response.completed':
                self.complete = completed_response(event.get('response', {}))
                # The terminal payload carries the authoritative body; a shrunken
                # increment stream cannot prove the text it never delivered.
                settled = settled_response(event.get('response', {}))
                if settled is not None:
                    self.declared.append(settled)
            elif self.protocol == 'anthropic' and event['type'] == 'message_stop':
                self.complete = completed_reason('anthropic', event.get('stop_reason', self.stop_reason))
        if self.protocol == "responses" and event.get("type") in {"response.completed", "response.incomplete", "response.failed"}:
            response_event = event.get("response", {})
            implementation_end_reason.set((response_event.get("incomplete_details") or {}).get("reason") or response_event.get("status") or event.get("type"))
        if event.get("type") == "message_stop":
            implementation_end_reason.set(event.get("stop_reason"))
        elif self.protocol == "anthropic" and event.get("type") == "message_delta":
            self.stop_reason = event.get('delta', {}).get('stop_reason')
            implementation_end_reason.set(self.stop_reason)
        if self.protocol == "responses" and event.get("type") == "response.output_text.delta":
            self.chunks.append(event["delta"])
        elif self.protocol == "anthropic" and event.get("type") == "content_block_delta":
            delta = event["delta"]
            if delta.get("type") == "text_delta":
                self.chunks.append(delta["text"])
        elif self.protocol == "gemini":
            for candidate in event.get("candidates", [])[:1]:
                if candidate.get("finishReason"):
                    self.finished = True
                    self.complete = completed_reason(self.protocol, candidate['finishReason'])
                    implementation_end_reason.set(candidate["finishReason"])
                self.chunks.extend(part["text"] for part in candidate.get("content", {}).get("parts", [])
                                   if "text" in part and not part.get("thought"))
        elif self.protocol == "openai":
            for choice in event.get("choices", [])[:1]:
                if choice.get("finish_reason"):
                    self.finished = True
                    self.complete = completed_reason(self.protocol, choice['finish_reason'])
                    implementation_end_reason.set(choice["finish_reason"])
                self.chunks.append(choice.get("delta", {}).get("content") or "")

    def text(self, *, require_completion: bool = True) -> str:
        if generation.no_replay() and not self.complete:
            raise RelayStreamInterrupted('无法确认模型已完整结束。')
        if not self.finished and require_completion and any(self.chunks):
            raise RelayStreamInterrupted("收到部分内容后，数据流提前结束。")
        received = "".join(self.chunks)
        # Some protocols publish the authoritative body in the terminal event
        # (responses' response.completed.response.output). There a terminal event
        # that declares more than the increments delivered proves the text is a
        # fragment, so it may never earn a complete-response receipt.
        # Gemini and chat-completion streams carry no such body — their terminal
        # chunk is a normal delta — so they are judged by the finish reason alone.
        if self.declared:
            if self.declared[-1] != received:
                raise RelayStreamInterrupted("最终事件与收到的正文不一致。")
        elif self.complete and self.protocol == 'responses' and any(self.chunks):
            # `response.completed` always carries the authoritative body, so a
            # completion without one cannot prove the text that arrived.
            raise RelayStreamInterrupted("最终事件未提供正文，无法确认响应完整。")
        return received


def streamed_text(response: httpx.Response, protocol: str) -> str:
    parser = RelayEventText(protocol)
    for line in response.iter_lines():
        parser.feed(line)
    return parser.text(require_completion=protocol != "gemini")
async def relay_chat_with_retries(url: str, headers: dict[str, str], payload: dict[str, Any], protocol: str) -> httpx.Response:
    from .app import (
        implementation_log, implementation_progress, implementation_task_context, relay_request,
    )

    last_error: HTTPException | None = None
    for attempt in range(2):
        try:
            task_id = implementation_task_context.get()
            if task_id:
                now = datetime.now(timezone.utc).isoformat()
                for progress in implementation_progress.values():
                    if progress.get("task_id") == task_id:
                        progress.update({"stage": "model_request", "updated_at": now})
                implementation_log("model_request_started", retry_count=attempt)
            stream_protocol = protocol

            generation.check_model_deadline()
            timeout = generation.MODEL_CALL_SECONDS if generation.no_replay() else 240
            response = await relay_request("POST", url, timeout, headers=headers, json=payload, check_status=False,
                                           raw_transport_errors=True, stream_protocol=stream_protocol)
            if implementation_task_context.get():
                implementation_log("model_http_response", http_status=response.status_code, retry_count=attempt)
            if response.status_code == 408 and generation.no_replay():
                raise HTTPException(504, generation.UNKNOWN)
            if response.status_code in {502, 503, 504, 524}:
                check_relay_response(response)
            if protocol != "openai":
                check_relay_response(response)
            return response
        except (httpx.ReadError, httpx.RemoteProtocolError) as exc:
            raise RelayStreamInterrupted("读取上游数据流时连接中断。") from exc
        except httpx.ReadTimeout:
            if implementation_task_context.get():
                implementation_log("model_http_failure", retry_count=attempt, error_type="TimeoutException")
            last_error = HTTPException(504, "上游请求等待超时")
        except httpx.RequestError as exc:
            if implementation_task_context.get():
                implementation_log("model_http_failure", retry_count=attempt, error_type=type(exc).__name__)
            raise HTTPException(504, f"网络连接错误：{exc.__class__.__name__}") from exc
        except RelayStreamInterrupted:
            raise
        except HTTPException as exc:
            if exc.status_code not in {502, 503, 504}:
                raise
            last_error = exc
        if generation.no_replay():
            raise HTTPException(504, generation.UNKNOWN) from last_error
        if attempt < 1:
            delay = 1.5 * (attempt + 1)
            if implementation_task_context.get():
                implementation_log("model_request_retry", retry_count=attempt + 1, delay_seconds=delay)
            await asyncio.sleep(delay)
    raise HTTPException(504, f"模型中继连续 2 次请求失败。最后错误：{last_error.detail if last_error else '上游超时'}。请检查 endpoint、网络和服务状态后重新生成。")


async def chat(messages: list[dict[str, str]], request: Request | None = None, *, images: tuple[str, ...] = ()) -> str:
    from .app import channel, chat_with_channel

    return await chat_with_channel(messages, channel(request, "text"), images=images)


async def chat_with_channel(messages: list[dict[str, str]], text_channel: ChannelConfig, *, images: tuple[str, ...] = ()) -> str:
    from .app import (
        implementation_end_reason, implementation_log, implementation_task_context,
        relay_chat_with_retries,
    )

    started = time.monotonic()
    if (row := run_logs.active.get()) is not None:
        row['model'] = text_channel[2]
    input_bytes = len(json.dumps(messages, ensure_ascii=False).encode("utf-8")) + sum(len(image) * 3 // 4 for image in images)
    base, api_key, model, protocol = text_channel
    if not api_key:
        raise HTTPException(503, "Configure the text relay endpoint and API key in Model settings.")
    headers = {"Authorization": f"Bearer {api_key}"}
    base_v1 = versioned_base(base, "v1")
    if protocol == "gemini":
        url = gemini_url(base, model).removesuffix(":generateContent") + ":streamGenerateContent?alt=sse"
        headers = {"x-goog-api-key": api_key}
        payload = {"systemInstruction": {"parts": [{"text": messages[0]["content"]}]}, "contents": [
            {"role": "model" if message["role"] == "assistant" else "user", "parts": [{"text": message["content"]}]}
            for message in messages[1:]
        ]}
    elif protocol == "anthropic":
        url = f"{base_v1}/messages"
        headers = {"x-api-key": api_key, "anthropic-version": "2023-06-01"}
        payload = {"model": model, "system": messages[0]["content"], "messages": [dict(message) for message in messages[1:]], "max_tokens": 8192}
    elif protocol == "responses":
        url = f"{base_v1}/responses"
        payload = {"model": model, "input": [dict(message) for message in messages]}
    else:
        url = f"{base_v1}/chat/completions"
        payload = {"model": model, "messages": [dict(message) for message in messages], "temperature": 0.3}
    # Stream model output so upstream relays see activity while the model is working.
    if protocol != "gemini":
        payload["stream"] = True
    responses_input: Any = [dict(message) for message in messages]
    if images:
        image_parts = [f"data:image/png;base64,{image}" for image in images]
        last_user = max(index for index, message in enumerate(messages) if message["role"] == "user")
        responses_input = [dict(message) for message in messages]
        responses_input[last_user]["content"] = [
            {"type": "input_text", "text": messages[last_user]["content"]},
            *[{"type": "input_image", "image_url": url} for url in image_parts],
        ]
        if protocol == "gemini":
            payload["contents"][last_user - 1]["parts"].extend(
                {"inlineData": {"mimeType": "image/png", "data": image}} for image in images
            )
        elif protocol == "anthropic":
            payload["messages"][last_user - 1]["content"] = [
                {"type": "text", "text": messages[last_user]["content"]},
                *[{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": image}} for image in images],
            ]
        elif protocol == "responses":
            payload["input"] = responses_input
        else:
            payload["messages"][last_user]["content"] = [
                {"type": "text", "text": messages[last_user]["content"]},
                *[{"type": "image_url", "image_url": {"url": url}} for url in image_parts],
            ]
    response_protocol = protocol
    # The upstream relay already retries; bound additional stream replays here.
    max_stream_retries = 0 if generation.no_replay() else 1
    for stream_attempt in range(max_stream_retries + 1):
        implementation_end_reason.set(None)
        try:
            response = await relay_chat_with_retries(url, headers, payload, response_protocol)
            if not generation.correcting.get() and response_protocol == "openai" and needs_responses_endpoint(response):
                response_protocol = "responses"
                url = f"{base_v1}/responses"
                payload = {"model": model, "input": responses_input, "stream": True}
                response = await relay_chat_with_retries(url, headers, payload, response_protocol)
            check_relay_response(response)
            text = response.extensions.get("frontloom_streamed_text")
            if text is not None or "text/event-stream" in response.headers.get("content-type", ""):
                if generation.no_replay() and response.extensions.get('frontloom_complete') is not True:
                    raise HTTPException(504, generation.UNKNOWN)
                if text is None:
                    raise HTTPException(502, "Text relay returned an unreadable event stream.")
                if not text.strip():
                    raise HTTPException(502, "Text relay returned no usable text.")
                if implementation_task_context.get():
                    implementation_log("model_response", elapsed_ms=round((time.monotonic() - started) * 1000), input_bytes=input_bytes, output_bytes=len(text.encode("utf-8")), http_status=response.status_code, end_reason=implementation_end_reason.get() or "not_exposed_by_provider_stream", parse_result="text")
                return text
            result = response.json()
            if response_protocol == "gemini":
                parts = result["candidates"][0]["content"]["parts"]
                implementation_end_reason.set(result["candidates"][0].get("finishReason"))
                text = "".join(part["text"] for part in parts if "text" in part and not part.get("thought"))
            elif response_protocol == "anthropic":
                implementation_end_reason.set(result.get("stop_reason"))
                text = "".join(part["text"] for part in result["content"] if part.get("type") == "text")
            elif response_protocol == "responses":
                implementation_end_reason.set((result.get("incomplete_details") or {}).get("reason") or result.get("status"))
                text = "".join(part["text"] for item in result["output"] if item.get("type") == "message" for part in item["content"] if part.get("type") == "output_text")
            else:
                implementation_end_reason.set(result["choices"][0].get("finish_reason"))
                text = result["choices"][0]["message"]["content"]
            if response_protocol == 'responses' and (generation.no_replay() or 'status' in result):
                if not completed_response(result):
                    raise HTTPException(504, generation.UNKNOWN)
            elif generation.no_replay() and (result.get('error') or not completed_reason(
                    response_protocol, implementation_end_reason.get())):
                raise HTTPException(504, generation.UNKNOWN)
            if isinstance(text, str) and text.strip():
                if implementation_task_context.get():
                    implementation_log("model_response", elapsed_ms=round((time.monotonic() - started) * 1000), input_bytes=input_bytes, output_bytes=len(text.encode("utf-8")), http_status=response.status_code, end_reason=implementation_end_reason.get() or "not_exposed_by_provider_response", parse_result="text")
                return text
            raise HTTPException(502, "Text relay returned no usable text.")
        except (RelayStreamInterrupted, httpx.ReadError, httpx.RemoteProtocolError) as exc:
            if generation.no_replay():
                raise HTTPException(504, generation.UNKNOWN) from exc
            if stream_attempt == max_stream_retries:
                detail = exc.detail if isinstance(exc, RelayStreamInterrupted) else "读取上游数据流时连接中断。"
                raise HTTPException(502, f"模型生成中断，已重试 {stream_attempt} 次。{detail}") from (exc.__cause__ or exc)
            delay = 2 ** stream_attempt
            if implementation_task_context.get():
                implementation_log("model_stream_retry", retry_count=stream_attempt + 1, delay_seconds=delay,
                                   error_type=type(exc.__cause__ or exc).__name__)
            await asyncio.sleep(delay)
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            if generation.no_replay():
                raise HTTPException(504, generation.UNKNOWN) from None
            raise HTTPException(502, "Text relay returned no usable text.")
    raise HTTPException(502, "The upstream relay repeatedly interrupted model generation.")
