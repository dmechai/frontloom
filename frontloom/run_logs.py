"""私有 JSONL 运行日志。只接收业务数据，不接收渠道凭据。"""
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
RESPONSE_SUMMARY_LIMIT = 4000
NAME = re.compile(r'run-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl')
active = ContextVar('run_log', default=None)


def _safe_record(record):
    safe = {key: value for key, value in record.items() if key not in {'prompt', 'response'}}
    response = record.get('response')
    if isinstance(response, str) and response:
        safe['response_summary'] = response[:RESPONSE_SUMMARY_LIMIT]
        if len(response) > RESPONSE_SUMMARY_LIMIT:
            safe['response_truncated'] = True
    return safe


def append(directory, record):
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (directory / '.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            now = datetime.now(timezone.utc)
            today = now.date().isoformat()
            cutoff = (now.date() - timedelta(days=6)).isoformat()
            safe = _safe_record(record)
            safe['timestamp'] = now.isoformat()
            line = (json.dumps(safe, ensure_ascii=False) + '\n').encode()
            try:
                cap = max(1, int(os.getenv('FRONTLOOM_RUN_LOG_MAX_BYTES', LIMIT)))
            except ValueError:
                cap = LIMIT
            part = 0
            volumes = []
            for entry in directory.iterdir():
                match = NAME.fullmatch(entry.name)
                if match and match[1] < cutoff:
                    entry.unlink()
                elif match:
                    number = int(match[2] or 0)
                    volumes.append((match[1], number, entry, entry.stat().st_size))
                    if match[1] == today:
                        part = max(part, number)
            stem = f'run-{today}'
            path = directory / (stem + (f'.{part}' if part else '') + '.jsonl')
            if path.exists() and path.stat().st_size + len(line) > min(LIMIT, cap // 4):
                part += 1
                path = directory / f'{stem}.{part}.jsonl'
            total = sum(size for _, _, _, size in volumes)
            for _, _, entry, size in sorted(volumes):
                if total + min(len(line), cap) <= cap:
                    break
                entry.unlink()
                total -= size
            if len(line) > cap:
                return
            with os.fdopen(os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600), 'ab') as output:
                output.write(line)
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
