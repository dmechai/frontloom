"""写码批次：单工作区项目独占，按实际提交顺序保存已校验编辑。"""
import asyncio
import fcntl
import json
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from hashlib import sha256
from time import time
from uuid import uuid4

from fastapi import HTTPException

from . import job_history, project_storage

current = ContextVar('generation', default=None)
UNKNOWN = '响应超时或连接中断，未收到完整结果。上游结果未知，未自动重发。'
CORRECTION_LIMIT = 2
correcting = ContextVar('correcting', default=False)


@contextmanager
def correction_request():
    token = correcting.set(True)
    try:
        yield
    finally:
        correcting.reset(token)


MODEL_CALL_SECONDS = 600
model_deadline = ContextVar('implementation_model_deadline', default=None)


def check_model_deadline():
    deadline = model_deadline.get()
    if deadline is not None and asyncio.get_running_loop().time() >= deadline:
        raise TimeoutError


@asynccontextmanager
async def model_call(progress):
    # One clock for the entire call, including DNS, protocol negotiation and SSE.
    loop = asyncio.get_running_loop()
    deadline = loop.time() + MODEL_CALL_SECONDS
    if deadline <= loop.time():
        raise HTTPException(503, '写码等待时间已用尽，未发送请求。')
    calls = progress.setdefault('model_deadlines', {})
    call_id = uuid4().hex
    calls[call_id] = deadline
    token = model_deadline.set(deadline)
    try:
        async with asyncio.timeout_at(deadline):
            yield
            # Also reject a late return from buffered reads without a scheduling point.
            check_model_deadline()
    finally:
        model_deadline.reset(token)
        calls.pop(call_id)


def no_replay():
    return model_deadline.get() is not None or correcting.get() or current.get() is not None


def corrections_used(record):
    used = record.get('correction_requests_used', 0)
    return used if type(used) is int and 0 <= used <= CORRECTION_LIMIT else CORRECTION_LIMIT


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def busy(path):
    # GET 不创建锁文件；进程退出后内核释放锁。
    try:
        with path.with_suffix('.lock').open('rb') as stream:
            fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except FileNotFoundError:
        pass
    except BlockingIOError:
        return True
    return False


def verified_entries(data):
    for item in data.get('entries') or []:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        seal = entry.pop('seal', None)
        idx = entry.get('index')
        if (data.get('basis') and type(idx) is int and 0 <= idx < len(data['pages'])
                and data['pages'][idx]['state'] == 'saved'
                and seal == digest(['isolated-html-v1', data['basis'], entry])):
            yield item


def public(data, active=False):
    verified = {entry['index'] for entry in verified_entries(data)}
    pages = []
    for index, page in enumerate(data['pages']):
        item = dict(page)
        if index not in verified and item['state'] in ('saved','verified','staged'):
            item['state'] = 'checking'
        if not active and item['state'] == 'sending':
            item['state'] = 'unknown'
        # A page that went out without a proven complete response is an unknown
        # result, whatever local bookkeeping calls it, so no entry may re-send it.
        if not active and item['state'] in ('failed', 'queued') and send_receipt(page) == 'unproven':
            item['state'] = 'unknown'
        pages.append(item)
    unknown = any(p['state'] == 'unknown' for p in pages)
    return dict(batch_id=data['id'], pages=pages, completed=len(verified), total=len(pages),
                shared_file_policy=data['policy'], auto_repair=data['auto'], uncertain=unknown,
                correction_requests_used=corrections_used(data),
                correction_requests_remaining=CORRECTION_LIMIT - corrections_used(data),
                **({'reason': 'result_unknown', 'detail': UNKNOWN} if unknown else {}))


def batch_path(project_dir, batch_id):
    """Resolve a server-issued batch ID without ever treating it as a path."""
    if not isinstance(batch_id, str) or len(batch_id) != 32 or any(c not in '0123456789abcdef' for c in batch_id):
        raise HTTPException(404, '写码批次不存在。')
    directory = project_dir / 'generations'
    if directory.is_symlink():
        raise HTTPException(404, '写码批次不存在。')
    path = directory / f'{batch_id}.json'
    if path.is_symlink():
        raise HTTPException(404, '写码批次不存在。')
    return path


def recorded_indices(data):
    entries = data.get('entries')
    if not isinstance(entries, list) or any(
        not isinstance(entry, dict) or type(entry.get('index')) is not int
        or not 0 <= entry['index'] < len(data['pages']) for entry in entries
    ):
        raise HTTPException(409, '无法核实暂存记录，未发送请求。')
    return {entry['index'] for entry in entries}


SEND_MARKERS = ('started', 'attempt_id', 'received_attempt_id', 'completed_attempt_id', 'refused_attempt_id')


def send_receipt(page):
    """Classify a page's send history: 'unsent', 'complete', 'refused' or 'unproven'.

    'complete' means the relay returned a full response for this exact attempt:
    mark('checking') stamps both the received and the completed receipt with the
    same attempt id once chat_with_channel returned.
    'refused' means the attempt ended with a definite upstream refusal that
    produced no response at all, recorded by mark(..., receipt='refused').
    Anything else that still carries a send marker proved only that a request
    went out, so re-sending it could duplicate an unknown result.
    """
    if not any(key in page for key in SEND_MARKERS):
        return 'unsent'
    attempt = page.get('attempt_id')
    if not (isinstance(attempt, str) and attempt and page.get('started')):
        return 'unproven'
    if page.get('received_attempt_id') == attempt and page.get('completed_attempt_id') == attempt:
        return 'complete'
    if page.get('refused_attempt_id') == attempt:
        return 'refused'
    return 'unproven'


def require_proven_resend(parent, indices):
    """Refuse to re-send pages whose previous request left no complete response."""
    pages = parent.get('pages')
    if not isinstance(pages, list):
        raise HTTPException(409, '无法核实原批次记录，未发送请求。')
    for index in indices:
        page = pages[index]
        if not isinstance(page, dict):
            raise HTTPException(409, '无法核实原页面记录，未发送请求。')
        if send_receipt(page) == 'unproven':
            raise HTTPException(409, '原批次已发送请求但无法核实完整响应，未重发。')


def require_failed_parent(parent, requested):
    pages = parent.get('pages')
    if parent.get('parent_batch') or not isinstance(pages, list) or not pages:
        raise HTTPException(409, '请核对原始批次，不能从子批次续跑。')
    saved = recorded_indices(parent)
    selected = set(requested)
    if not selected or len(requested) != len(selected):
        raise HTTPException(409, '请明确选择原始失败页。')
    seen = set()
    for index, page in enumerate(pages):
        if not isinstance(page, dict) or not isinstance(page.get('id'), str) or page['id'] in seen:
            raise HTTPException(409, '无法核实原始页面记录。')
        seen.add(page['id'])
        if page['id'] not in selected:
            continue
        if page.get('state') != 'failed' or index in saved:
            raise HTTPException(409, '仅允许选择来源批次中明确失败的页面续跑。')
        # Older receipts proved only that some text arrived, not protocol completion.
        if send_receipt(page) == 'unproven':
            raise HTTPException(409, '原批次已发送请求但无法核实完整响应，未重发。')
    if not selected <= seen:
        raise HTTPException(409, '所选页面不属于原始批次。')


def require_unsent_forks(project_dir, parent_id, snapshot, requested):
    # Called under the project's generation lock. The parent is immutable, so its
    # failed states alone cannot tell us whether a later fork already sent a page.
    directory = project_dir / 'generations'
    if not directory.exists():
        return
    for path in directory.iterdir():
        if path.suffix != '.json':
            continue
        child = job_history.read(batch_path(project_dir, path.stem))
        if child.get('id') != path.stem or not child.get('parent_batch'):
            raise HTTPException(409, '无法核实续跑记录，未发送请求。')
        if child['parent_batch'] != parent_id:
            continue
        pages = child.get('pages')
        if not isinstance(pages, list) or not pages or child.get('source_snapshot') != snapshot:
            raise HTTPException(409, '无法核实续跑来源，未发送请求。')
        verified = {entry['index'] for entry in verified_entries(child)}
        for index, page in enumerate(pages):
            if not isinstance(page, dict) or not page.get('id'):
                raise HTTPException(409, '无法核实续跑页面，未发送请求。')
            if page['id'] not in requested:
                continue
            # A valid sealed checkpoint is the only result that can exempt a
            # page from the send-history guard. Corrupt or legacy entries do not.
            entries = child.get('entries')
            if not isinstance(entries, list) or any(not isinstance(entry, dict) for entry in entries):
                raise HTTPException(409, '无法核实续跑暂存记录，未发送请求。')
            recorded = {entry.get('index') for entry in entries}
            if index in verified:
                continue
            receipt = send_receipt(page)
            if page.get('state') == 'queued' and receipt == 'unsent':
                continue
            # A failed page with no checkpoint and no send receipt was never sent.
            if page.get('state') == 'failed' and receipt == 'unsent' and index not in recorded:
                continue
            # A complete response followed by local validation failure is safe
            # to resume; an unknown or partially recorded attempt is not.
            if page.get('state') == 'failed' and receipt in ('complete', 'refused'):
                continue
            raise HTTPException(409, '所选页在续跑批次中已有请求或结果未确定，未重发。')


def require_parent_fork_history(parent_path, parent, requested):
    """Apply the independent-fork guard to an ordinary parent-batch resume."""
    if parent.get('parent_batch'):
        raise HTTPException(409, '请核对原始批次，不能从子批次普通续跑。')
    require_unsent_forks(parent_path.parent, parent['id'], digest(parent_path.read_bytes().hex()), requested)


def status(path, plan, *, lock_path=None, batch_id=None):
    legacy = job_history.read(path)
    index = job_history.read(job_history.code_file(plan))
    if batch_id is not None:
        if legacy.get('id') == batch_id:
            data = legacy
        else:
            data = job_history.read(batch_path(path.parent, batch_id))
    elif index.get('id') and legacy.get('id') != index.get('id'):
        candidate = batch_path(path.parent, index['id']) if isinstance(index.get('id'), str) and len(index['id']) == 32 else None
        data = job_history.read(candidate) if candidate and candidate.is_file() else legacy
    else:
        data = legacy
    if not data.get('pages') or data.get('owner') != digest(str(plan)):
        return {}
    record = job_history.read(job_history.code_file(plan))
    active = busy(lock_path or path) and index.get('id') == data.get('id')
    if not active and any(p['state'] == 'unknown' for p in data['pages']):
        return {'status': 'unknown', **public(data, False)}
    if record.get('id') != data['id']:
        if batch_id is not None:
            return {'status': 'failed', **public(data, False)}
        # 进程可能停在原子保存检查点和更新会话索引之间。
        return {'status': 'running' if active else 'interrupted', **public(data, active)}
    if record.get('status') == 'ready':
        return {'status': 'ready', **public(data, active)}
    if record.get('status') not in ('running', 'failed', 'unknown', 'cancelled', 'ready'):
        return {}
    state = record['status']
    if state == 'running' and not active:
        state = 'interrupted'
    return {'status': state, **(data.get('error') or {}), **public(data, active)}


class Batch:
    def __init__(self, path, plan, options, *, lock_path=None, source_path=None, batch_id=None):
        self.path = path
        self.lock_path = lock_path or path
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        self.source_path = source_path
        self.source_snapshot = None
        self.batch_id = batch_id
        self.plan = plan
        self.lock = self.lock_path.with_suffix('.lock').open('ab')
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lock.close()
            raise HTTPException(409, '已有写码任务，请查询后台任务。') from None
        try:
            self.prepare(options)
        except BaseException:
            self.lock.close()
            raise

    def prepare(self, options):
        old = job_history.read(self.source_path or self.path)
        owner = digest(str(self.plan))
        self.previous = None
        self.id = self.batch_id or uuid4().hex
        self.data = None
        self.options = options
        record = job_history.read(job_history.code_file(self.plan))
        if options.failed_only:
            if not self.source_path or not options.previous_batch or options.restart or options.confirm_unknown:
                raise HTTPException(409, '独立续跑参数无效。')
            source_bytes = self.source_path.read_bytes()
            old = job_history.read(self.source_path)
            self.source_snapshot = digest(source_bytes.hex())
            if old.get('id') != options.previous_batch or old.get('owner') != owner or not old.get('pages'):
                raise HTTPException(409, '来源批次无法核实。')
            requested = list(options.page_ids or [])
            require_failed_parent(old, requested)
            if record.get('status') in ('writing', 'partial_failure'):
                raise HTTPException(409, '请先核对写回状态。')
            if record.get('status') == 'ready' and self.plan.exists():
                if not options.replace_token or job_history.read(self.plan).get('token') != options.replace_token:
                    raise HTTPException(409, '已有方案，请查询后台任务并确认替换。')
            require_unsent_forks(self.source_path.parent, old['id'], self.source_snapshot, requested)
            self.previous = old
            return
        if self.source_path:
            raise HTTPException(409, '未启用独立续跑。')
        if old.get('id') and old['id'] == record.get('id') and record.get('status') == 'ready':
            # 方案已提交，进程却未能清除检查点，不再把它视作半成品。
            old = {}
        if old.get('status') == 'interrupted':
            raise HTTPException(409, '写码记录无法读取，请先核对存储。')
        if options.previous_batch and options.previous_batch != old.get('id'):
            raise HTTPException(409, '批次已变化，请查询后台任务。')
        if old.get('pages'):
            view = public(old)
            if old['owner'] != owner:
                raise HTTPException(409, '其他会话有未结束的写码批次，请回原会话核对。')
            if view['uncertain']:
                raise HTTPException(409, UNKNOWN)
            if not options.previous_batch:
                raise HTTPException(409, '已有暂存进度，请查询后台任务。')
            saved = recorded_indices(old)
            requested = [page['id'] for index, page in enumerate(old['pages']) if index not in saved]
            require_parent_fork_history(self.path, old, requested)
            require_proven_resend(old, [i for i in range(len(old['pages'])) if i not in saved])
            if not options.restart:
                self.previous = old
        if not old.get('pages') and record.get('status') == 'ready' and self.plan.exists():
            if not options.replace_token or job_history.read(self.plan).get('token') != options.replace_token:
                raise HTTPException(409, '已有方案，请查询后台任务并确认替换。')
        if record.get('status') in ('writing', 'partial_failure'):
            raise HTTPException(409, '请先核对写回状态。')

    def initialize_failed_fork(self):
        if not self.options.failed_only or not self.previous or self.data is not None:
            return
        selected = list(self.options.page_ids or [])
        titles = {page['id']: page.get('title', '') for page in self.previous['pages']}
        self.save(dict(id=self.id, owner=digest(str(self.plan)), parent_batch=self.options.previous_batch,
                       source_snapshot=self.source_snapshot, basis='', previous=self.options.previous_batch,
                       policy=self.options.shared_file_policy, auto=self.options.auto_repair,
                       correction_requests_used=corrections_used(self.previous), entries=[], status='starting',
                       pages=[dict(id=page_id, title=titles[page_id], state='queued') for page_id in selected]))
        job_history.save(job_history.code_file(self.plan), self.id, 'running')

    def begin(self, pages, basis):
        if self.previous and self.options.failed_only:
            if digest(self.source_path.read_bytes().hex()) != self.source_snapshot:
                raise HTTPException(409, '来源批次已变化，未创建续跑任务。')
            requested = list(self.options.page_ids or [])
            if requested != [page['id'] for page in pages]:
                raise HTTPException(409, '新批次页面与明确选中范围不一致。')
            require_failed_parent(self.previous, requested)
        if self.previous and not self.options.failed_only and self.previous.get('basis') != basis:
            raise HTTPException(409, '源码已变化或生成依据不一致，不能续跑。')
        data = dict(id=self.id, owner=digest(str(self.plan)), basis=basis,
                    previous=self.options.previous_batch, parent_batch=self.options.previous_batch if self.options.failed_only else None,
                    source_snapshot=self.source_snapshot if self.options.failed_only else None,
                    policy=self.options.shared_file_policy, auto=self.options.auto_repair,
                    correction_requests_used=corrections_used(self.previous) if self.previous else 0, entries=[], pages=[
                        dict(id=p['id'], title=p['title'], state='queued') for p in pages])
        if self.previous and not self.options.failed_only:
            data['pages'] = public(self.previous)['pages']
            data['entries'] = list(verified_entries(self.previous))
            data['correction_requests_used'] = corrections_used(self.previous)
        self.save(data)
        job_history.save(job_history.code_file(self.plan), self.id, 'running')

    def save(self, data):
        if self.lock.closed:
            raise HTTPException(409, '批次已结束。')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        project_storage.atomic_text(self.path, json.dumps(data))
        self.data = data

    def reserve_correction(self):
        used = corrections_used(self.data)
        if not self.options.auto_repair or used >= CORRECTION_LIMIT:
            return False
        self.save(dict(self.data, correction_requests_used=used + 1))
        return True

    def mark(self, index, state, *, receipt=None):
        pages = list(self.data['pages'])
        page = pages[index] = dict(pages[index], state=state, updated=time())
        if state == 'sending':
            page.pop('received_attempt_id', None)
            page.pop('completed_attempt_id', None)
            page.pop('refused_attempt_id', None)
            page.update(attempt_id=uuid4().hex, started=time())
        elif state == 'checking' and self.data['pages'][index]['state'] == 'sending':
            # chat_with_channel returned; subsequent local validation may still fail.
            page['received_attempt_id'] = page['completed_attempt_id'] = page['attempt_id']
        elif receipt == 'refused' and page.get('attempt_id'):
            # A definite refusal produced no response, so this exact attempt is
            # known to have no result and may be retried safely.
            page['refused_attempt_id'] = page['attempt_id']
        self.save(dict(self.data, pages=pages))

    def checkpoint(self, entry, candidate_hash):
        pages = list(self.data['pages'])
        index = entry['index']
        if pages[index]['state'] != 'checking':
            return
        pages[index] = dict(pages[index], state='saved', updated=time())
        record = dict(entry, candidate_hash=candidate_hash)
        record['seal'] = digest(['isolated-html-v1', self.data['basis'], record])
        self.save(dict(self.data, pages=pages, entries=[*self.data['entries'], record]))

    def finish(self, task):
        try:
            if not self.data:
                return
            result = ({'status': 'cancelled'} if task.cancelled() else {'status': 'failed'}
                      if task.exception() else task.result())
            state = result.get('status', 'ready')
            if state == 'failed' and any(page['state'] == 'unknown' for page in self.data['pages']):
                state = 'unknown'
            if state == 'ready':
                if not self.data.get('parent_batch'):
                    self.path.unlink(missing_ok=True)
                else:
                    self.save(dict(self.data, status='ready'))
            else:
                error = {k: result[k] for k in ('reason', 'detail', 'page_id') if k in result}
                try:
                    self.save(dict(self.data, error=error))
                finally:
                    job_history.save(job_history.code_file(self.plan), self.id, state)
        except OSError:
            # 已原子保存的最后一个检查点仍可供只读查询；不能因此重发。
            import logging
            logging.getLogger(__name__).exception('Failed to finalize generation state')
        finally:
            self.lock.close()
