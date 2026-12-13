import asyncio
import unittest

from frontloom import jobs


class JobTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_waits_for_cleanup_and_keeps_result(self):
        registry = {}
        cleaned = asyncio.Event()

        async def work():
            try:
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0)
                cleaned.set()

        task = jobs.start(registry, ('workspace', 'project'), work())
        await asyncio.sleep(0)
        self.assertIsNone(jobs.active(registry, ('other', 'project')))
        await jobs.cancel_and_wait(task)
        self.assertTrue(cleaned.is_set())
        self.assertTrue(task.cancelled())
        self.assertIs(registry['workspace', 'project'], task)
        self.assertIsNone(jobs.active(registry, ('workspace', 'project')))

    async def test_old_plan_cannot_cancel_replacement(self):
        registry = {}
        old = jobs.start(registry, 'p', asyncio.sleep(0))
        await old
        new = jobs.start(registry, 'p', asyncio.Event().wait())
        jobs.detach_and_cancel(registry, 'p', old)
        self.assertIs(jobs.active(registry, 'p'), new)
        jobs.detach_and_cancel(registry, 'p', new)
        self.assertNotIn('p', registry)
        with self.assertRaises(asyncio.CancelledError):
            await new

    async def test_owned_result_expires_only_for_original_task(self):
        registry = {}
        owner = ('workspace', 'session', 'project', 'page')
        old = jobs.start_owned(registry, 'id', owner, asyncio.sleep(0))
        self.assertEqual(jobs.active_id(registry, owner), 'id')
        self.assertIsNone(jobs.active_id(registry, ('workspace', 'other', 'project', 'page')))
        await old
        self.assertIsNone(jobs.active_id(registry, owner))
        new = jobs.start_owned(registry, 'id', owner, asyncio.sleep(0))
        self.assertFalse(jobs.discard(registry, 'id', old))
        await new
        self.assertTrue(jobs.discard(registry, 'id', new))
        self.assertFalse(registry)
