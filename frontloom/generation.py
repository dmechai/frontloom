"""写码批次：单工作区项目独占，按实际提交顺序保存已校验编辑。"""
import fcntl
import json
from contextlib import contextmanager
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


def no_replay():
    return correcting.get() or current.get() is not None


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
        if not active and item['state'] in ('sending', 'checking'):
            item['state'] = 'unknown' if item['state'] == 'sending' else 'failed'
        pages.append(item)
    unknown = any(p['state'] == 'unknown' for p in pages)
    return dict(batch_id=data['id'], pages=pages, completed=len(verified), total=len(pages),
                shared_file_policy=data['policy'], auto_repair=data['auto'], uncertain=unknown,
                correction_requests_used=corrections_used(data),
                correction_requests_remaining=CORRECTION_LIMIT - corrections_used(data),
                **({'reason': 'result_unknown', 'detail': UNKNOWN} if unknown else {}))


def status(path, plan):
    data = job_history.read(path)
    if not data.get('pages') or data.get('owner') != digest(str(plan)):
        return {}
    record = job_history.read(job_history.code_file(plan))
    active = busy(path)
    if record.get('id') != data['id']:
        # 进程可能停在原子保存检查点和更新会话索引之间。
        return {'status': 'running' if active else 'interrupted', **public(data, active)}
    if record.get('status') not in ('running', 'failed', 'cancelled'):
        return {}
    state = record['status']
    if state == 'running' and not active:
        state = 'interrupted'
    return {'status': state, **(data.get('error') or {}), **public(data, active)}


class Batch:
    def __init__(self, path, plan, options):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.plan = plan
        self.lock = path.with_suffix('.lock').open('ab')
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
        old = job_history.read(self.path)
        owner = digest(str(self.plan))
        self.previous = None
        self.id = uuid4().hex
        self.data = None
        self.options = options
        record = job_history.read(job_history.code_file(self.plan))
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
            if view['uncertain'] and not (options.previous_batch and options.confirm_unknown):
                raise HTTPException(409, UNKNOWN)
            if not options.previous_batch:
                raise HTTPException(409, '已有暂存进度，请查询后台任务。')
            if not options.restart:
                self.previous = old
        if not old.get('pages') and record.get('status') == 'ready' and self.plan.exists():
            if not options.replace_token or job_history.read(self.plan).get('token') != options.replace_token:
                raise HTTPException(409, '已有方案，请查询后台任务并确认替换。')
        if record.get('status') in ('writing', 'partial_failure'):
            raise HTTPException(409, '请先核对写回状态。')

    def begin(self, pages, basis):
        if self.previous and self.previous.get('basis') != basis:
            raise HTTPException(409, '源码已变化或生成依据不一致，不能续跑。')
        data = dict(id=self.id, owner=digest(str(self.plan)), basis=basis,
                    previous=self.options.previous_batch, policy=self.options.shared_file_policy,
                    auto=self.options.auto_repair, correction_requests_used=0, entries=[], pages=[
                        dict(id=p['id'], title=p['title'], state='queued') for p in pages])
        if self.previous:
            data['pages'] = public(self.previous)['pages']
            data['entries'] = list(verified_entries(self.previous))
            data['correction_requests_used'] = corrections_used(self.previous)
        self.save(data)
        job_history.save(job_history.code_file(self.plan), self.id, 'running')

    def save(self, data):
        if self.lock.closed:
            raise HTTPException(409, '批次已结束。')
        project_storage.atomic_text(self.path, json.dumps(data))
        self.data = data

    def reserve_correction(self):
        used = corrections_used(self.data)
        if not self.options.auto_repair or used >= CORRECTION_LIMIT:
            return False
        self.save(dict(self.data, correction_requests_used=used + 1))
        return True

    def mark(self, index, state):
        pages = list(self.data['pages'])
        page = pages[index] = dict(pages[index], state=state, updated=time())
        if state == 'sending':
            page.update(attempt_id=uuid4().hex, started=time())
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
            if state == 'ready':
                self.path.unlink(missing_ok=True)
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
