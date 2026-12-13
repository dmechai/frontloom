"""事件循环内的任务登记。调用方负责键、去重策略、进度与持久化。"""
import asyncio
from collections.abc import Coroutine
from typing import Any, TypeVar

K = TypeVar('K')
Owner = TypeVar('Owner')


def start(jobs: dict[K, asyncio.Task], key: K, work: Coroutine) -> asyncio.Task:
    task = asyncio.create_task(work)
    jobs[key] = task
    return task


def active(jobs: dict[K, asyncio.Task], key: K) -> asyncio.Task | None:
    task = jobs.get(key)
    return task if task and not task.done() else None


def start_owned(jobs: dict[str, tuple[Owner, asyncio.Task]], job_id: str,
                owner: Owner, work: Coroutine) -> asyncio.Task:
    task = asyncio.create_task(work)
    jobs[job_id] = owner, task
    return task


def active_id(jobs: dict[str, tuple[Owner, asyncio.Task]], owner: Owner) -> str | None:
    return next((key for key, (who, task) in jobs.items() if who == owner and not task.done()), None)


def discard(jobs: dict[K, Any], key: K, expected: asyncio.Task) -> bool:
    """旧任务的 finally 或过期回调不能清掉复用同一键的新任务。"""
    entry = jobs.get(key)
    task = entry[1] if isinstance(entry, tuple) else entry
    if task is not expected or task is None:
        return False
    del jobs[key]
    return True


def detach_and_cancel(jobs: dict[K, asyncio.Task], key: K, task: asyncio.Task) -> None:
    if discard(jobs, key, task):
        task.cancel()


async def cancel_and_wait(task: asyncio.Task) -> None:
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
