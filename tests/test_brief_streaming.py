import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from frontloom import app


class BriefStreamingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(app.settings, 'data_dir', self.root))
        self.enterContext(patch.object(app.settings, 'enable_run_logs', True))
        self.enterContext(patch.object(app.settings, 'isolate_browser_workspaces', False))
        self.enterContext(patch.object(app, 'channel', return_value=('https://relay.example', 'test', 'model', 'openai')))
        self.enterContext(patch.object(app.asyncio, 'sleep'))
        self.messages = [{'role': 'user', 'content': '生成文档'}]

    def relay(self, handler):
        client = httpx.AsyncClient
        self.enterContext(patch.object(httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(handler), **kw)))

    def finished(self):
        path, = (self.root / 'logs').glob('*.jsonl')
        return [row for row in map(json.loads, path.read_text().splitlines()) if row['event'] == 'finished']

    async def test_briefs_stop_at_done_without_waiting_for_eof(self):
        class LiveStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'data: {"choices":[{"delta":{"content":"doc"}}]}\n\n'
                yield b'data: [DONE]\n\n'
                raise AssertionError('read past completion')

        def handler(request):
            self.assertIn('text/event-stream', request.headers['accept'])
            self.assertTrue(json.loads(request.content)['stream'])
            return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=LiveStream())

        self.relay(handler)
        for stage in ('shared_brief', 'page_document'):
            with patch.object(app.settings, 'enable_run_logs', stage == 'page_document'):
                self.assertEqual(await app.brief_run('p', stage, None).send(self.messages), 'doc')
                self.assertFalse(hasattr(app, 'brief_streaming'))
        self.assertEqual(self.finished()[0]['response_summary'], 'doc')

    async def test_job_logs_transport_error_and_final_status(self):
        def disconnect(request):
            raise httpx.RemoteProtocolError('connection closed')

        async def document(*args):
            return await app.brief_run('p', 'page_document', None).send(self.messages)

        self.relay(disconnect)
        with patch.object(app, 'make_document', document), self.assertRaises(app.HTTPException) as error:
            await app.run_page_brief_job('job', 'p', 'page', None, app.BriefInput())
        self.assertEqual(error.exception.status_code, 502)
        self.assertNotIn('RemoteProtocolError', error.exception.detail)
        self.assertNotIn('connection closed', error.exception.detail)
        self.assertIn('重试', error.exception.detail)
        self.assertFalse(hasattr(app, 'brief_streaming'))
        rows = self.finished()
        self.assertEqual([r['stage'] for r in rows], ['relay', 'relay', 'page_document', 'page_document_job'])
        self.assertTrue(all(r['error_type'] == 'RemoteProtocolError' for r in rows))
        self.assertEqual(rows[-1]['http_status'], 502)

    async def test_http_502_logged_before_json_retry(self):
        responses = iter([httpx.Response(502), httpx.Response(200, json={'choices': [{'message': {'content': 'ok'}}]})])
        self.relay(lambda request: next(responses))
        self.assertEqual(await app.brief_run('p', 'page_document', None).send(self.messages), 'ok')
        failure, success, _ = self.finished()
        self.assertEqual((failure['status'], failure['error_type']), (502, 'HTTPStatusError'))
        self.assertIsNone(success['error_type'])
