"""项目索引和不可变的生成说明。索引原子替换是提交点。"""
from functools import wraps
from hashlib import sha256
import json
import logging
from pathlib import Path
import re
from threading import RLock
from uuid import uuid4


_lock = RLock()


def write_lock():
    return _lock


def serialized(fn):
    """仅用于同步读改写，不跨 await 持锁。"""
    @wraps(fn)
    def locked(*args, **kwargs):
        with _lock:
            return fn(*args, **kwargs)
    return locked


def atomic_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(f'.{uuid4().hex}.tmp')
    try:
        temporary.write_text(text, encoding='utf-8')
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def prompt_path(index: Path, pid: str, ref: str) -> Path:
    if not re.fullmatch('[a-f0-9]{64}', ref):
        raise ValueError('Invalid prompt reference')
    return index.parent / 'prompts' / sha256(pid.encode()).hexdigest() / f'{ref}.txt'


def read_prompt(index, pid, item):
    if item.get('prompt'):
        return item['prompt']
    try:
        return prompt_path(index, pid, item['prompt_ref']).read_bytes().decode()
    except (KeyError, OSError, ValueError):
        return ''


def notes(item, page):
    text = item.get('revision_notes') or item.get('design_notes') or page.get('design_notes', '')
    old = item.get('prompt', '')
    if not text and not old.startswith(('Render a production-quality', 'Design a frontend visual for')):
        text = old
    return text or ''


def _refs(data):
    return {(pid, item['prompt_ref']) for pid, project in data.items()
            for item in project.get('artifacts', []) if item.get('prompt_ref')}


@serialized
def save(index, data):
    previous = _refs(json.loads(index.read_text())) if index.exists() else set()
    data = {pid: {**project, 'artifacts': [dict(item) for item in project.get('artifacts', [])],
                  **({'analysis': dict(project['analysis'])} if project.get('analysis') else {})}
            for pid, project in data.items()}
    created = set()
    try:
        for pid, project in data.items():
            analysis = project.get('analysis') or {}
            if 'pages' in analysis:
                if 'pages' not in project:
                    project['pages'] = analysis['pages']
                analysis.pop('pages')
            for item in project.get('artifacts', []):
                prompt = item.pop('prompt', '')
                if not prompt:
                    continue
                ref = sha256(prompt.encode()).hexdigest()
                item['prompt_ref'] = ref
                path = prompt_path(index, pid, ref)
                if not path.exists():
                    atomic_text(path, prompt)
                    created.add(path)
        atomic_text(index, json.dumps(data, ensure_ascii=False, indent=2))
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        raise
    # 同一稿件可关联多页，最后一条引用消失后再删。
    for pid, ref in previous - _refs(data):
        try:
            prompt_path(index, pid, ref).unlink(missing_ok=True)
        except (OSError, ValueError):
            logging.exception('清理生成说明失败')
