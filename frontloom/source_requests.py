"""业务层的文本预算和观测。渠道、协议与重试仍完全交给调用方的 chat。"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from hashlib import sha256
from uuid import uuid4

from fastapi import HTTPException

from . import run_logs

STRUCTURE_LIMIT = 16 * 1024
SOURCE_LIMIT = 32 * 1024
BODY_LIMIT = 8 * 1024
DOCUMENT_LIMIT = 24 * 1024


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def digest(value):
    return sha256(dump(value).encode()).hexdigest()


def messages(system, context):
    return [{"role": "system", "content": system}, {"role": "user", "content": dump(context)}]


def size(msg):
    # 与 chat_with_channel 的文本输入字节口径一致，包括外层消息和双重 JSON 转义。
    return len(json.dumps(msg, ensure_ascii=False).encode("utf-8"))


def parse_json(text):
    try:
        return json.loads(re.sub(r"^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$", "", text.strip(), flags=re.I))
    except (TypeError, ValueError) as exc:
        raise HTTPException(502, "文本模型没有返回有效 JSON，本批未计入完成。") from exc


class ModelRun:
    def __init__(self, project_id, operation, send, before_part=None, log_directory=None):
        self.project_id = project_id
        self.operation = operation
        self.send = send
        self.before_part = before_part
        self.log_directory = log_directory
        self.id = uuid4().hex
        self.started = time.monotonic()
        self.count = 0
        self.first_upper = None

    def log(self, **fields):
        record = dict(event="source_read", project=self.project_id, run=self.id,
                      operation=self.operation, batch=self.count)
        record.update(fields)
        logging.getLogger(__name__).info(dump(record))
        if self.log_directory and (parent := run_logs.active.get()):
            run_logs.append(self.log_directory, {
                "run_id": parent["run_id"], "span_id": uuid4().hex,
                "task_type": parent["task_type"], "project_id": self.project_id,
                "workspace_id": parent["workspace_id"], "stage": fields.get("stage", self.operation),
                **record,
            })

    async def call(self, stage, limit, msg, page=""):
        n = size(msg)
        if n > limit:
            raise HTTPException(422, f"单次输入为 {n} 字节，超过 {limit} 字节；未发送，请拆分无法分割的要求。")
        self.count += 1
        if self.before_part:
            self.before_part(self.count)
        queued = time.monotonic()
        batch = self.count
        limiter = None
        if limit == DOCUMENT_LIMIT:
            loop = asyncio.get_running_loop()
            limiter = getattr(loop, '_frontloom_documents', None)
            if limiter is None:
                limiter = loop._frontloom_documents = asyncio.Semaphore(2)
            await limiter.acquire()
        started = time.monotonic()
        timings = dict(batch=batch, queue_ms=round((started-queued)*1000))
        try:
            result = await self.send(msg)
            if not isinstance(result, str) or not result.strip():
                raise HTTPException(502, "本批没有收到有效模型正文。")
        except BaseException as exc:
            self.log(stage=stage, page=page, input_bytes=n, elapsed_ms=round((time.monotonic()-started)*1000),
                     error_type=type(exc).__name__, status=getattr(exc, "status_code", None),
                     model_ms=round((time.monotonic()-started)*1000), **timings)
            raise
        finally:
            if limiter:
                limiter.release()
        end = time.monotonic()
        elapsed = round((end-started)*1000)
        if self.first_upper is None:
            self.first_upper = round((end-self.started)*1000)
        # 当前渠道返回完整正文；这是首字耗时上界，不冒充流事件观测。
        self.log(stage=stage, page=page, input_bytes=n, elapsed_ms=elapsed, first_text_upper_ms=elapsed,
                 operation_first_text_upper_ms=self.first_upper, model_ms=elapsed, **timings)
        return result

    def finish(self):
        self.log(stage="end", elapsed_ms=round((time.monotonic()-self.started)*1000),
                 operation_first_text_upper_ms=self.first_upper)


def batches(items, fits, max_items=None):
    batch = []
    for item in items:
        if max_items is not None and len(batch) >= max_items:
            yield batch
            batch = []
        if not fits([*batch, item]):
            if batch:
                yield batch
            if not fits([item]):
                raise HTTPException(422, "索引键或不可拆分的输入超过单批预算，请缩小范围。")
            batch = []
        batch.append(item)
    if batch:
        yield batch


# 优先取接近容量上限的章节、组件、函数、样式块起点，再退到换行或字符。
BOUNDARY = re.compile(r"(?m)^\s*(?:#{1,6}\s|(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|def|const)\s|<(?:section|template|script|style|main)\b|[.#@][^\n{}]+\{)")


def slices(text, fits, overlap=0):
    start = 0
    while start < len(text):
        # 先指数探测，避免对超大文件反复序列化整个剩余后缀。
        lo, step = start, 1024
        hi = min(len(text), start + step)
        while fits(start, hi):
            lo = hi
            if hi == len(text):
                break
            step *= 2
            hi = min(len(text), start + step)
        while lo + 1 < hi:
            mid = (lo + hi) // 2
            if fits(start, mid):
                lo = mid
            else:
                hi = mid
        if lo == start:
            raise HTTPException(422, "路径、页标识或用户要求占满了该批预算，请缩短后重试。")
        end = lo
        if end < len(text):
            near = max(start + 1, start + (end-start)//2)
            end = max((m.start() for m in BOUNDARY.finditer(text, near, lo)), default=0)
            if not end:
                end = text.rfind("\n", near, lo) + 1 or lo
        yield start, end
        if end == len(text):
            break
        start = end - min(overlap, (end-start)//4)


def fields(value, key=()):
    """保留来源键与所有叶值，不按长度截掉列表或用户原文。"""
    if isinstance(value, dict) and value:
        for k, v in value.items():
            yield from fields(v, (*key, k))
    elif isinstance(value, list) and value:
        for i, v in enumerate(value):
            yield from fields(v, (*key, i))
    else:
        yield key, value


def context_parts(value, fits):
    for key, val in fields(value):
        row = {"field": key, "value": val}
        if fits([row]):
            yield row
        elif isinstance(val, str):
            def part(a, b):
                return {"field": key, "range": [a, b], "value": val[a:b]}
            for a, b in slices(val, lambda a, b: fits([part(a, b)])):
                yield part(a, b)
        else:
            raise HTTPException(422, "说明字段标识过长，无法在预算内发送。")


async def markdown(run, stage, system, context, page="", *, require_merge=False):
    nominal = messages(system, context)
    if size(nominal) <= DOCUMENT_LIMIT:
        run.log(stage=stage, page=page, batches=1, compressed_bytes=size(nominal))
        return await run.call(stage, DOCUMENT_LIMIT, nominal, page)
    # 长原文按有来源的章节拆开；每项要求恰好进入一个批次，不递归压缩用户原文。
    system += (" 本次只写所给章节涉及的内容，不补写其他章节。field 和 range 标明在原文中的位置。"
               "保留本片中的强制约束、用户编辑、具体值和证据引用；不要重复标题和通用引言。")
    render = lambda rows: messages(system, {"sections": rows})
    fits = lambda rows: size(render(rows)) <= DOCUMENT_LIMIT
    parts = list(batches(context_parts(context, fits), fits))
    run.log(stage=stage, page=page, batches=len(parts), compressed_bytes=size(nominal))
    drafts = []
    for i in range(0, len(parts), 2):
        tasks = [asyncio.create_task(run.call(stage, DOCUMENT_LIMIT, render(batch), page))
                 for batch in parts[i:i+2]]
        try:
            drafts.extend(await asyncio.gather(*tasks))
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    # 可无损携带全部章节时再统一行文；否则保留各章，不能用最后一批替代整份文档。
    merge = messages(system.split(" 本次只写")[0] + " 合并以下全部章节，保留每条用户约束及证据，不新增要求。",
                     {"chapters": drafts})
    if len(drafts) > 1 and size(merge) <= DOCUMENT_LIMIT:
        return await run.call(stage + "_merge", DOCUMENT_LIMIT, merge, page)
    if require_merge:
        raise HTTPException(422, "共享方向分片无法在预算内安全合并；原有共享方向未更改，请缩短输入或稍后重试。")
    return "\n\n".join(drafts)
