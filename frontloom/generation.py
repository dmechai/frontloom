"""写码批次：单工作区项目独占，按实际提交顺序保存已校验编辑。"""
import fcntl
import json
from contextvars import ContextVar
from hashlib import sha256
from time import time
from uuid import uuid4

from fastapi import HTTPException

from . import job_history, project_storage

current = ContextVar('generation', default=None)
UNKNOWN = '响应超时或连接中断，未收到完整结果。上游结果未知，未自动重发。'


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


def public(data, active=False):
    pages = []
    for page in data['pages']:
        item = dict(page)
        if not active and item['state'] in ('sending', 'checking'):
            item['state'] = 'unknown' if item['state'] == 'sending' else 'failed'
        pages.append(item)
    unknown = any(p['state'] == 'unknown' for p in pages)
    verified = {entry['index'] for entry in data.get('entries', []) if entry.get('verified')}
    return dict(batch_id=data['id'], pages=pages, completed=len(verified), total=len(pages),
                shared_file_policy=data['policy'], auto_repair=data['auto'], uncertain=unknown,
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
            # Only entries explicitly marked after the complete render gate are
            # eligible for reuse. Staged/static-checked edits are never success.
            verified = {entry['index'] for entry in old.get('entries', []) if entry.get('verified')}
            if verified != set(range(len(old['pages']))):
                for index, page in enumerate(view['pages']):
                    if index not in verified and page['state'] not in ('unknown', 'failed'):
                        page['state'] = 'queued'
                view['completed'] = len(verified)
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
        if self.previous and self.previous['basis'] != basis:
            raise HTTPException(409, '源码已变化或生成依据不一致，不能续跑。')
        data = dict(id=self.id, owner=digest(str(self.plan)), basis=basis,
                    previous=self.options.previous_batch, policy=self.options.shared_file_policy,
                    auto=self.options.auto_repair, entries=[], pages=[
                        dict(id=p['id'], title=p['title'], state='queued') for p in pages])
        if self.previous:
            verified = {entry['index'] for entry in self.previous.get('entries', []) if entry.get('verified')}
            data['pages'] = [dict(page, state='verified' if index in verified else 'queued')
                             for index, page in enumerate(public(self.previous)['pages'])]
            data['entries'] = [entry for entry in self.previous['entries'] if entry.get('verified')]
        self.save(data)
        job_history.save(job_history.code_file(self.plan), self.id, 'running')

    def save(self, data):
        if self.lock.closed:
            raise HTTPException(409, '批次已结束。')
        project_storage.atomic_text(self.path, json.dumps(data))
        self.data = data

    def mark(self, index, state, entry=None):
        pages = list(self.data['pages'])
        page = pages[index] = dict(pages[index], state=state, updated=time())
        if state == 'sending':
            page.update(attempt_id=uuid4().hex, started=time())
        entries = self.data['entries']
        if entry:
            entries = [*entries, entry]
        self.save(dict(self.data, pages=pages, entries=entries))

    def verify_entries(self, indexes):
        indexes = set(indexes)
        entries = [dict(entry, verified=True) if entry.get('index') in indexes else entry
                   for entry in self.data.get('entries', [])]
        pages = [dict(page, state='verified' if index in indexes else page['state'], updated=time())
                 for index, page in enumerate(self.data['pages'])]
        self.save(dict(self.data, pages=pages, entries=entries))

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
