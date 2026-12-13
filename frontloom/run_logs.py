"""私有 JSONL 运行日志。只接收业务数据，不接收渠道凭据。"""
import base64
import fcntl
import json
import logging
import os
import re
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from uuid import uuid4

LIMIT = 100 * 1024 * 1024
NAME = re.compile(r'run-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl')
active = ContextVar('run_log', default=None)


def physical_lines(line, timestamp):
    if len(line) <= LIMIT:
        yield line
        return
    # 极大单条记录按字节分块。每行仍是 JSON，拼合解码后可还原原记录。
    group = uuid4().hex
    chunk_size = (LIMIT - 512) * 3 // 4
    count = (len(line) + chunk_size - 1) // chunk_size
    for index in range(count):
        block = line[index * chunk_size:(index + 1) * chunk_size]
        yield (json.dumps(dict(timestamp=timestamp, chunk_group=group, index=index,
                               count=count, data_b64=base64.b64encode(block).decode('ascii'))) + '\n').encode()


def append(directory, record):
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (directory / '.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            now = datetime.now(timezone.utc)
            today = now.date().isoformat()
            cutoff = (now.date() - timedelta(days=6)).isoformat()
            line = (json.dumps(dict(record, timestamp=now.isoformat()), ensure_ascii=False) + '\n').encode()
            part = 0
            for entry in directory.iterdir():
                match = NAME.fullmatch(entry.name)
                if match and match[1] < cutoff:
                    entry.unlink()
                elif match and match[1] == today:
                    part = max(part, int(match[2] or 0))
            stem = f'run-{today}'
            path = directory / (stem + (f'.{part}' if part else '') + '.jsonl')
            for fragment in physical_lines(line, now.isoformat()):
                if path.exists() and path.stat().st_size + len(fragment) > LIMIT:
                    part += 1
                    path = directory / f'{stem}.{part}.jsonl'
                with os.fdopen(os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600), 'ab') as output:
                    output.write(fragment)
    except (OSError, ValueError, TypeError):
        logging.getLogger(__name__).exception('运行日志写入失败')


@contextmanager
def span(directory, task, project, workspace, stage, **fields):
    if directory is None:
        yield None
        return
    parent = active.get()
    row = dict(run_id=parent['run_id'] if parent else uuid4().hex, span_id=uuid4().hex,
               task_type=task, project_id=project, workspace_id=workspace, stage=stage,
               model=None, prompt=None, response=None, paths=[], total_ms=0, model_ms=0,
               write_ms=0, error=None)
    row.update(fields)
    start = time.monotonic()
    append(directory, dict(row, event='started'))
    token = active.set(row)
    try:
        yield row
    except BaseException as exc:
        row['error'] = str(getattr(exc, 'detail', exc)) or type(exc).__name__
        row['error_type'] = type(exc).__name__
        if hasattr(exc, 'status_code'):
            row.setdefault('http_status', exc.status_code)
            if exc.__cause__ is not None:
                row['error_type'] = type(exc.__cause__).__name__
        raise
    finally:
        active.reset(token)
        row['total_ms'] = round((time.monotonic() - start) * 1000, 3)
        if stage == 'relay':
            row['status'] = row.get('http_status')
            row['elapsed_ms'] = row['total_ms']
            row['error_type'] = row.get('error_type') or None
        append(directory, dict(row, event='finished'))
        if parent:
            parent['model_ms'] += row['model_ms']
            parent['write_ms'] += row['write_ms']
            if row['model']:
                parent['model'] = row['model']


@contextmanager
def measure(field):
    start = time.monotonic()
    try:
        yield
    finally:
        if (row := active.get()) is not None:
            row[field] += round((time.monotonic() - start) * 1000, 3)
