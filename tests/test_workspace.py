import asyncio
import base64
from threading import Event
from hashlib import sha256
import io
import time
import json
import os
import re
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

from PIL import Image

from fastapi.testclient import TestClient

from frontloom import app as module


def inventory_reply(messages, inventory, features):
    payload = json.loads(messages[1]['content'])
    if 'chunks' in payload:
        return json.dumps({'observations': [{'ref': c['ref'], 'features': features} for c in payload['chunks']]})
    return json.dumps(inventory)


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        # 单独隔离浏览器与视觉模型；仍执行写前、写后凭证复核。
        async def inspect(pid, key, root, project, designs, images, changes, *args):
            files, workspace = module.visual_gate.bundle(root, changes)
            proof = module.visual_gate.proof(root, files, workspace, project, designs, images)
            pages = [dict(page_id=i, entry=e, status='passed', issues=[]) for e, i in proof['routes'].items()]
            return dict(version='test', proof=proof, status='passed', pages=pages)
        def test_scenes(files, workspace, pages, ids):
            entries = (['index.html'] + ['index.html#' + stage for stage in module.visual_gate.STAGES]
                       if workspace else sorted(name for name in files if name.endswith('.html')))
            routes = {}
            for page in pages:
                if page['id'] not in ids:
                    continue
                route = (page.get('path') or '/').lstrip('/')
                base = route.split('#', 1)[0] or 'index.html'
                if base not in entries:
                    base = 'index.html' if 'index.html' in entries else entries[0]
                entry = base if base not in routes else base + '#' + page['id']
                routes[entry] = page['id']
            return routes
        for name, fake in [('inspect_batch', inspect), ('scenes', test_scenes)]:
            mock = patch.object(module.visual_gate, name, fake)
            mock.start()
            self.addCleanup(mock.stop)

    def test_workspace_module_graph(self):
        from frontloom.source_index import source_paths
        admitted = set(source_paths(Path(module.__file__).parents[1]))

        static = Path(module.__file__).parent / "static"
        markup = (static / "index.html").read_text()
        entries = re.findall(r'<script type="module" src="/static/app.js\?v=(\d+)"', markup)
        self.assertEqual(len(entries), 1)
        visited = set()

        def visit(name, parents):
            self.assertNotIn(name, parents, f"Circular import: {parents} -> {name}")
            if name in visited:
                return
            if not name.startswith("vendor/"):
                self.assertIn(f"frontloom/static/{name}", admitted)
            source = (static / name).read_text()
            for url in re.findall(r'''^import\s+(?:[^;]+?\s+from\s+)?['"]\./([^'"]+)['"]''', source, re.M):
                dependency, _, version = url.partition("?v=")
                self.assertEqual(version, entries[0], url)
                visit(dependency, parents + [name])
            visited.add(name)

        visit("app.js", [])
        self.assertEqual({p.name for p in static.glob("*.js")}, {n for n in visited if "/" not in n})

    def test_inventory_page_list_has_no_selected_only_filter(self):
        static = Path(module.__file__).parent / "static"
        markup = (static / "index.html").read_text()
        script = (static / "inventory.js").read_text()
        update_filter = script.split("function updateBriefsInventoryFilter() {", 1)[1].split("$('inventoryMore').onclick", 1)[0]

        self.assertNotIn('id="briefsAllPages"', markup)
        self.assertNotIn('id="briefsSelectedPages"', markup)
        self.assertNotIn("briefsSelectedOnly", script)
        self.assertIn("const included = !query || row.dataset.search.includes(query);", update_filter)
        self.assertIn("$('selectRecommendedPages')", update_filter)
        self.assertIn("$('inventoryMore')", update_filter)

    def test_image_model_environment_aliases_prefer_specific_names_and_fallback_to_legacy(self):
        with patch.dict(os.environ, {}, clear=True):
            os.environ.update({
                "FRONTLOOM_IMAGE_MODEL_KEY": "image-key-new",
                "MODEL_API_KEY": "legacy-key",
                "IMAGE_MODEL_BASE_URL": "https://image.example/v1",
                "MODEL_BASE_URL": "https://legacy.example/v1",
                "IMAGE_MODEL_NAME": "image-model-new",
                "IMAGE_MODEL": "image-model-old",
            })
            preferred = module.Settings(_env_file=None)
            with patch.object(module, "settings", preferred):
                self.assertEqual(module.channel(None, "image"),
                                 ("https://image.example/v1", "image-key-new", "image-model-new", "openai"))
                self.assertTrue(module.config()["image_configured"])
                self.assertTrue(module.config()["ai_configured"])

            for name in ("FRONTLOOM_IMAGE_MODEL_KEY", "IMAGE_MODEL_BASE_URL", "IMAGE_MODEL_NAME"):
                os.environ.pop(name)
            legacy = module.Settings(_env_file=None)
            self.assertEqual((legacy.image_model_base_url.rstrip("/"), legacy.image_model_api_key, legacy.image_model),
                             ("https://legacy.example/v1", "legacy-key", "image-model-old"))
            with patch.object(module, "settings", legacy):
                self.assertEqual(module.channel(None, "image"),
                                 ("https://legacy.example/v1", "legacy-key", "image-model-old", "openai"))

            os.environ.clear()
            os.environ.update({"FRONTLOOM_IMAGE_MODEL_KEY": "image-only-key", "IMAGE_MODEL_BASE_URL": "https://image-only.example/v1"})
            image_only = module.Settings(_env_file=None)
            with patch.object(module, "settings", image_only):
                self.assertFalse(module.config()["ai_configured"])
                self.assertTrue(module.config()["image_configured"])

    def test_isolated_workspace_cookie_is_initialized_before_api_requests(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            with patch.object(module.settings, "isolate_browser_workspaces", True), patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), TestClient(module.app, base_url="https://testserver") as client:
                page = client.get("/")
                self.assertIn("frontloom_workspace", page.cookies)
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post(f"/api/pages/{project}/missing-page/document", json={"language": "zh"})
                self.assertEqual(response.status_code, 404)
                self.assertEqual(client.get(f"/api/projects/{project}").status_code, 200)

    def test_workspace_is_not_gated_by_app_login(self):
        client = TestClient(module.app)
        self.assertEqual(client.get("/").status_code, 200)
        self.assertEqual(client.get("/api/config").status_code, 200)

    def test_project_must_be_inside_allowlisted_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "allowed"
            project = root / "frontend"
            outside = Path(tmp) / "private"
            project.mkdir(parents=True)
            (project / "index.html").write_text("<main>Demo</main>")
            outside.mkdir()
            old_roots, old_data = module.settings.allowed_project_roots, module.settings.data_dir
            module.settings.allowed_project_roots = str(root)
            module.settings.data_dir = Path(tmp) / "data"
            try:
                client = TestClient(module.app)
                roots = client.get("/api/directories").json()
                self.assertEqual(roots, [{"name": "allowed", "path": str(root)}])
                self.assertEqual(client.get("/api/directories", params={"path": str(root)}).json()[0]["name"], "frontend")
                result = client.post("/api/projects", json={"path": str(project)})
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.json()["source"], {"readable": True, "indexed_files": 1})
                self.assertFalse(client.get("/api/projects").json()[0]["writable"])
                outside_response = client.get("/api/directories", params={"path": str(outside)})
                self.assertEqual(outside_response.status_code, 400)
                self.assertNotIn("ALLOWED_PROJECT_ROOTS", outside_response.json()["detail"])
                self.assertNotIn("WRITABLE_PROJECT_ROOTS", outside_response.json()["detail"])
                project_response = client.post("/api/projects", json={"path": str(outside)})
                self.assertEqual(project_response.status_code, 400)
                self.assertNotIn("ALLOWED_PROJECT_ROOTS", project_response.json()["detail"])
                self.assertNotIn("WRITABLE_PROJECT_ROOTS", project_response.json()["detail"])
                (project / "index.html").unlink()
                self.assertEqual(client.get(f"/api/projects/{result.json()['id']}").status_code, 422)
            finally:
                module.settings.allowed_project_roots, module.settings.data_dir = old_roots, old_data

    def test_project_defaults_to_write_access_when_the_mount_is_writable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "writable_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), TestClient(module.app) as client:
                created = client.post("/api/projects", json={"path": tmp})
                self.assertEqual(created.status_code, 200, created.text)
                self.assertTrue(created.json()["writable"])
                self.assertTrue(created.json()["write_access"]["available"])
                self.assertTrue(module.load_projects()[created.json()["id"]]["writable"])

    def test_saved_read_only_project_can_be_upgraded_without_get_writing_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            data_dir = root / "data"
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "writable_project_roots", tmp), patch.object(module.settings, "data_dir", data_dir), TestClient(module.app) as client:
                created = client.post("/api/projects", json={"path": tmp, "writable": False})
                project_id = created.json()["id"]
                index = data_dir / "projects.json"
                before = index.read_bytes()
                mtime = index.stat().st_mtime_ns
                reopened = client.get(f"/api/projects/{project_id}?refresh=true")
                self.assertEqual(reopened.status_code, 200, reopened.text)
                self.assertFalse(reopened.json()["writable"])
                self.assertEqual(reopened.json()["write_access"]["reason"], "项目当前保存为只读，可重新勾选写入权限启用。")
                self.assertEqual(index.read_bytes(), before)
                self.assertEqual(index.stat().st_mtime_ns, mtime)
                upgraded = client.post(f"/api/projects/{project_id}/access", json={"writable": True})
                self.assertEqual(upgraded.status_code, 200, upgraded.text)
                self.assertTrue(upgraded.json()["writable"])
                self.assertTrue(module.load_projects()[project_id]["writable"])

    def test_write_access_is_rejected_when_the_mount_is_not_writable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "writable_project_roots", ""), patch.object(module.settings, "data_dir", root / "data"), TestClient(module.app) as client:
                response = client.post("/api/projects", json={"path": tmp, "writable": True})
                self.assertEqual(response.status_code, 403)
                self.assertIn("服务器未开放该目录写入", response.json()["detail"])


    def test_orphan_design_can_be_explicitly_relinked_without_approving_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Current</main>")
            data_dir = root / "data"
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", data_dir), TestClient(module.app) as client:
                project_id = client.post("/api/projects", json={"path": tmp}).json()["id"]
                projects = module.load_projects()
                projects[project_id]["pages"] = [{"id": "current", "title": "Current", "path": "/", "selected": True, "document": "# Current brief"}]
                projects[project_id]["artifacts"] = [{"id": "legacy", "page_id": "removed-page", "filename": "legacy.png", "approved": True, "brief_revision": "old-revision", "reviewed_revision": "old-reviewed"}]
                module.save_projects(projects)
                image = data_dir / "projects" / project_id / "legacy.png"
                image.parent.mkdir(parents=True)
                image.write_bytes(b"image")
                response = client.post(f"/api/artifacts/{project_id}/legacy/link", json={"page_id": "current"})
                self.assertEqual(response.status_code, 200, response.text)
                linked = response.json()
                self.assertEqual(linked["page_id"], "current")
                self.assertFalse(linked["approved"])
                self.assertTrue(linked["previously_approved"])
                self.assertEqual(linked["brief_revision"], "old-revision")
                self.assertEqual(linked["reviewed_revision"], "old-reviewed")
                self.assertEqual(client.post(f"/api/artifacts/{project_id}/legacy/link", json={"page_id": "current"}).status_code, 409)

    def test_project_read_hides_retired_sample_without_clearing_analysis(self):

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Current project</main>")
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "data_dir", root / "data"),
            ):
                client = TestClient(module.app)
                created = client.post("/api/projects", json={"path": tmp}).json()
                project_id = created["id"]
                projects = module.load_projects()
                projects[project_id]["pages"] = [
                    {"id": "keep", "title": "Current page", "path": "/", "selected": True},
                    {"id": "retired", "title": "示例：植物店单页", "path": "examples/sample-store/index.html"},
                ]
                projects[project_id]["artifacts"] = [{"id": "old", "page_id": "retired"}]
                projects[project_id]["analysis"] = {"summary": "旧样例分析", "pages": [{"path": "examples/sample-store/index.html"}]}
                module.save_projects(projects)

                response = client.get(f"/api/projects/{project_id}")
                self.assertEqual(response.status_code, 200, response.text)
                data = response.json()
                self.assertEqual([page["id"] for page in data["pages"]], ["keep"])
                self.assertEqual(data["artifacts"], [])
                self.assertEqual(data['analysis']['summary'], '旧样例分析')
                self.assertEqual(len(module.load_projects()[project_id]['pages']), 2)
                self.assertFalse(data["analysis"]["design_brief_stale"])

    def test_project_read_hides_legacy_shared_direction_without_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project_id = "a" * 12
            project_dir = root / "projects" / project_id
            project_dir.mkdir(parents=True)
            old_image = project_dir / ("b" * 10 + ".png")
            old_image.write_bytes(b"legacy direction image")
            with patch.object(module.settings, "data_dir", root):
                module.save_projects({project_id: {
                    "path": tmp,
                    "direction_prompt": "obsolete prompt",
                    "artifacts": [
                        {"id": "legacy", "page_id": "direction", "filename": old_image.name},
                        {"id": "page-art", "page_id": "home", "filename": "c" * 10 + ".png"},
                    ],
                }})
                before = module.projects_file().read_bytes()
                project = module.get_project(project_id)
                self.assertNotIn("direction_prompt", project)
                self.assertEqual([artifact["id"] for artifact in project["artifacts"]], ["page-art"])
                self.assertTrue(old_image.exists())
                self.assertEqual(module.projects_file().read_bytes(), before)

    def test_streamed_code_proposal_text(self):
        events = [
            {"choices": [{"delta": {"content": '{"edits":'}}]},
            {"choices": [{"delta": {"content": '[]}'}}]},
            {"choices": []},
        ]
        response = module.httpx.Response(200, text="\n\n".join(f"data: {json.dumps(event)}" for event in events) + "\n\ndata: [DONE]\n")
        self.assertEqual(module.streamed_text(response, "openai"), '{"edits":[]}')
        with self.assertRaises(module.HTTPException) as error:
            module.check_relay_response(module.httpx.Response(524))
        self.assertEqual(error.exception.status_code, 504)
        self.assertIn("超时", error.exception.detail)

    def test_streamed_relay_error_preserves_upstream_reason(self):
        response = module.httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text='data: {"error":{"message":"model gateway: capacity exhausted","code":"overloaded"}}\n\n',
        )
        with self.assertRaises(module.HTTPException) as caught:
            module.streamed_text(response, "openai")
        self.assertIn("capacity exhausted", caught.exception.detail)
        self.assertIn("overloaded", caught.exception.detail)

    def test_retries_transient_model_relay_failures(self):
        async def exercise():
            ok = module.httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=[
                module.HTTPException(504, "upstream timeout"),
                ok,
            ]) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                result = await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertIs(result, ok)
                self.assertEqual(relay.await_count, 2)
                self.assertTrue(all(call.args[2] == 240 for call in relay.await_args_list))
            key = Path("heartbeat-test")
            module.implementation_progress[key] = {"status": "running", "task_id": "heartbeat-id", "stage": "generating"}
            context_token = module.implementation_task_context.set("heartbeat-id")
            try:
                with patch.object(module, "relay_request", new_callable=AsyncMock, return_value=ok):
                    await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                progress = module.implementation_progress[key]
                self.assertEqual(progress["stage"], "model_request")
                self.assertTrue(progress["updated_at"])
            finally:
                module.implementation_task_context.reset(context_token)
                module.implementation_progress.pop(key, None)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=module.httpx.ConnectError("refused")) as relay:
                with self.assertRaises(module.HTTPException):
                    await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertEqual(relay.await_count, 1)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=[module.httpx.ReadTimeout("read timed out"), ok]) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                result = await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertIs(result, ok)
                self.assertEqual(relay.await_count, 2)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=module.HTTPException(504, "timeout")) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                with self.assertRaises(module.HTTPException) as error:
                    await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertEqual(error.exception.status_code, 504)
                self.assertIn("2 次", error.exception.detail)
                self.assertEqual(relay.await_count, 2)
        module.asyncio.run(exercise())

    def test_writeback_restarts_interrupted_stream_without_exposing_partial_text(self):
        partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
        headers = {"content-type": "text/event-stream"}
        responses = [
            module.httpx.RemoteProtocolError("incomplete chunked read"),
            module.httpx.Response(200, headers=headers),
        ]
        responses[1].extensions["frontloom_streamed_text"] = "complete"
        key = Path("retry-test")
        progress = {"status": "running", "task_id": "retry-id"}

        def check_progress(delay):
            self.assertEqual(progress["status"], "running")
            self.assertNotIn("error", progress)

        with patch.dict(module.implementation_progress, {key: progress}), patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=responses) as request, patch.object(module.asyncio, "sleep", new_callable=AsyncMock, side_effect=check_progress) as sleep, self.assertLogs(module.__name__, level="INFO") as logs:
            token = module.implementation_task_context.set("retry-id")
            try:
                text = module.asyncio.run(module.chat_with_channel([], ("https://relay.test", "key", "model", "openai")))
            finally:
                module.implementation_task_context.reset(token)
        self.assertEqual(text, "complete")
        self.assertEqual(request.await_count, 2)
        self.assertEqual([call.args[0] for call in sleep.await_args_list], [1])
        retries = [json.loads(record.getMessage()) for record in logs.records if '"model_stream_retry"' in record.getMessage()]
        self.assertEqual([(event["task_id"], event["retry_count"]) for event in retries], [("retry-id", 1)])

    def test_writeback_consumes_live_events_and_closes_after_completion(self):
        async def exercise():
            class LiveStream(module.httpx.AsyncByteStream):
                closed = False

                async def __aiter__(self):
                    yield b': heartbeat\n\ndata: {"type":"response.output_text.delta","delta":"com'
                    yield b'plete"}\n\ndata: {"type":"response.completed","response":{"incomplete_details":null}}\n\n'
                    raise AssertionError("The client waited for EOF after the completion event")

                async def aclose(self):
                    self.closed = True

            stream = LiveStream()

            async def relay(request):
                self.assertEqual(request.headers["accept"], "text/event-stream, application/json")
                self.assertIs(json.loads(request.content)["stream"], True)
                self.assertTrue(request.url.path.endswith("/responses"))
                return module.httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=stream)

            client = module.httpx.AsyncClient(transport=module.httpx.MockTransport(relay))
            token = module.implementation_page_context.set("page")
            try:
                with patch.object(module.httpx, "AsyncClient", return_value=client):
                    result = await module.chat_with_channel([], ("https://relay.test", "key", "model", "responses"))
            finally:
                module.implementation_page_context.reset(token)
            self.assertEqual(result, "complete")
            self.assertTrue(stream.closed)

        module.asyncio.run(exercise())

    def test_writeback_live_stream_preserves_http_and_interruption_retries(self):
        async def exercise():
            class LiveStream(module.httpx.AsyncByteStream):
                def __init__(self, body):
                    self.body = body
                    self.closed = False

                async def __aiter__(self):
                    yield self.body

                async def aclose(self):
                    self.closed = True

            streams = [
                LiveStream(b"Gateway timeout"),
                LiveStream(b'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
                LiveStream(b'data: {"choices":[{"delta":{"content":"complete"}}]}\n\ndata: [DONE]\n\n'),
            ]
            responses = iter(zip((524, 200, 200), streams))

            async def relay(request):
                status, stream = next(responses)
                return module.httpx.Response(status, headers={"Content-Type": "text/event-stream"}, stream=stream)

            def new_client(**kwargs):
                return client_type(transport=module.httpx.MockTransport(relay), **kwargs)

            client_type = module.httpx.AsyncClient
            token = module.implementation_page_context.set("page")
            try:
                with (
                    tempfile.TemporaryDirectory() as tmp,
                    patch.object(module.settings, "data_dir", Path(tmp)),
                    patch.object(module.settings, "enable_run_logs", True),
                    patch.object(module.httpx, "AsyncClient", side_effect=new_client),
                    patch.object(module.asyncio, "sleep", new_callable=AsyncMock) as sleep,
                    module.run_span("代码生成", "stream-test", "page_attempt"),
                ):
                    result = await module.chat_with_channel([], ("https://relay.test", "key", "model", "openai"))
                self.assertEqual([call.args[0] for call in sleep.await_args_list], [1.5, 1])
            finally:
                module.implementation_page_context.reset(token)
            self.assertEqual(result, "complete")
            self.assertTrue(all(stream.closed for stream in streams))

        module.asyncio.run(exercise())

    def test_writeback_retry_limits_by_transport_phase(self):
        for failure, attempts in [(module.httpx.ReadError("reset"), 2), (module.httpx.ConnectError("DNS"), 1), (module.httpx.ConnectTimeout("timeout"), 1)]:
            with self.subTest(error=type(failure).__name__), patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=failure) as request, patch.object(module.asyncio, "sleep", new_callable=AsyncMock) as sleep:
                with self.assertRaises(module.HTTPException):
                    module.asyncio.run(module.chat_with_channel([], ("https://relay.test", "key", "model", "openai")))
                self.assertEqual(request.await_count, attempts)
                self.assertEqual(sleep.await_count, attempts - 1)

    def test_analysis_surfaces_relay_failure_detail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", new_callable=AsyncMock, side_effect=module.HTTPException(504, "中继连续超时")), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post("/api/analyze", json={"project_id": project})
                self.assertEqual(response.status_code, 504)
                self.assertIn("中继连续超时", response.json()["detail"])

    def test_analysis_job_returns_failure_detail_after_request_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", new_callable=AsyncMock, side_effect=module.HTTPException(504, "中继连续超时")), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                started = client.post("/api/analyze/jobs", json={"project_id": project})
                self.assertEqual(started.status_code, 202)
                for _ in range(100):
                    result = client.get(f"/api/analyze/jobs/{project}").json()
                    if result["status"] != "running":
                        break
                    time.sleep(0.01)
                self.assertEqual(result, {"status": "failed", "detail": "盘点响应超时，请检查模型设置后重试。"})

    def test_analysis_wraps_unexpected_failure_without_leaking_exception_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", new_callable=AsyncMock, side_effect=RuntimeError("private trace")), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post("/api/analyze", json={"project_id": project})
                self.assertEqual(response.status_code, 502)
                self.assertNotIn("RuntimeError", response.json()["detail"])
                self.assertNotIn("private trace", response.json()["detail"])

    def test_implementation_error_advice(self):
        cases = [
            ("Source changed since proposal", "重新打开项目"),
            ("Project is outside WRITABLE_PROJECT_ROOTS or read-only.", "勾选写入权限"),
            ("The upstream relay timed out.", "响应超时"),
            ("The proposal or confirmed designs changed.", "重新确认设计"),
            ("app.js: SyntaxError", "语法错误"),
            ("The model returned edits that could not be matched to the source.", "精确代码编辑"),
        ]
        for detail, expected in cases:
            with self.subTest(detail=detail):
                self.assertIn(expected, module.implementation_error_advice(detail))
        self.assertIn("文本模型服务", module.implementation_error_advice("上游中继中断了模型生成:capacity exhausted"))
        self.assertIn("换用", module.implementation_error_advice("模型中继等待上游响应超时（HTTP 524）"))

    def test_full_analysis_keeps_inventory_but_selects_only_recommended_design_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i in range(6):
                (root / f'screen-{i}').mkdir()
                (root / f'screen-{i}' / 'index.html').write_text(f'<main>Screen {i}</main>')
            inventory = {"summary": "Storefront", "recommended_design_count": 2, "design_recommendation": "Cover the main shop and checkout.", "pages": [
                {"title": f"Screen {i}", "path": f"/screen-{i}", "recommended": i < 2, "features": ["Keep for analysis"]}
                for i in range(6)
            ]}
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", side_effect=lambda msgs, req: inventory_reply(msgs, inventory, ['Keep for analysis'])), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post("/api/analyze", json={"project_id": project, "scope": "full"})
                self.assertEqual(response.status_code, 200, response.text)
                saved = client.get(f"/api/projects/{project}").json()
                self.assertEqual(len(saved["pages"]), 6)
                self.assertEqual(sum(page["selected"] for page in saved["pages"]), 0)
                self.assertEqual(sum(page["recommended"] for page in saved["pages"]), 2)
                self.assertEqual(saved["analysis"]["recommended_design_count"], 2)
                self.assertEqual(saved["pages"][5]["features"], ["Keep for analysis"])

    def test_single_page_analysis_focus_and_full_scope_prompt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main><h1>Account</h1><h2>Overview</h2></main><dialog><h2>Settings</h2></dialog>")
            inventory = {
                "summary": "Account workflow", "product_brief": "A customer portal.",
                "pages": [{"title": "Account", "path": "/index.html", "focus": True}],
                "journeys": [], "design_system": {"colors": "green"},
            }
            mock_chat = AsyncMock(side_effect=lambda msgs, req: inventory_reply(msgs, inventory, ['Overview']))
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module, "chat", mock_chat),
            ):
                client = TestClient(module.app)
                project_id = client.post("/api/projects", json={"path": tmp}).json()["id"]
                missing_target = client.post("/api/analyze", json={"project_id": project_id, "scope": "single"})
                self.assertEqual(missing_target.status_code, 422)
                result = client.post("/api/analyze", json={"project_id": project_id, "scope": "single", "target_page": "account settings"})
                self.assertEqual(result.status_code, 200, result.text)
                calls = mock_chat.await_args_list
                prompt = calls[0].args[0][1]["content"]
                self.assertEqual(json.loads(prompt)['task']['scope'], 'single')
                self.assertNotIn('<main>', prompt)
                self.assertIn("account settings", prompt)
                self.assertIn("ordered image_plan", calls[-1].args[0][0]["content"])
                self.assertIsNone(result.json()['image_plan'])
                saved = client.get(f"/api/projects/{project_id}").json()
                self.assertFalse(saved["pages"][0]["selected"])
                self.assertEqual(saved["analysis"]["scope"], "single")
                self.assertEqual(saved["analysis"]["target_page"], "account settings")
                saved["analysis"]["design_brief"] = "Shared design rules: consistent green palette, navigation, and responsive layout."
                saved["pages"][0]["document"] = "Account profile details."
                saved["pages"][0]["features"] = ["保持 4.2 公里原值"]
                saved["pages"].append({"id": "other", "title": "Home", "path": "/home", "document": "Overview."})
                saved["artifacts"] = [{"id": "approved-home", "page_id": "other", "approved": True, "prompt": "Use blue accents and compact cards."}]
                prompt = module.design_prompt(saved, saved["pages"][0]["id"], "")
                self.assertIn("A customer portal.", prompt)
                self.assertIn("Shared design rules", prompt)
                self.assertIn("green", prompt)
                self.assertIn("保持 4.2 公里原值", prompt)
                self.assertNotIn("Overview.", prompt)
                self.assertNotIn("Home", prompt)
                self.assertNotIn("Use blue accents", prompt)
                mock_chat.reset_mock()
                inventory['pages'] = []
                full = client.post("/api/analyze", json={"project_id": project_id, "scope": "full"})
                self.assertEqual(full.status_code, 200, full.text)
                calls = mock_chat.await_args_list
                self.assertEqual(json.loads(calls[0].args[0][1]['content'])['task']['scope'], 'full')
                self.assertEqual(full.json()["pages"][0]["features"], ["Overview"])
                self.assertEqual([p['title'] for p in full.json()['pages']], ['Account'])
                self.assertFalse(client.get(f"/api/projects/{project_id}").json()["pages"][0]["selected"])

    def test_design_direction_response_shapes_and_diagnostics(self):
        scenarios = ['强调自然气质的独立书店', '希望降低预约操作门槛的移动端页面', '适合周末活动与休闲阅读场景']
        items = [dict(name=f'方向{i}', style='自然', layout='单列', suitable_for=scenarios, prompt=f'设计{i}') for i in range(3)]
        project = {'pages': [dict(id='home', selected=True, document='书店预约')]}
        with (tempfile.TemporaryDirectory() as tmp,
              patch.object(module.settings, 'data_dir', Path(tmp)),
              patch.object(module.settings, 'enable_run_logs', True),
              patch.object(module, 'project_record', return_value=project),
              patch.object(module.settings, 'allow_browser_channel', True),
              patch.object(module, 'relay_addresses'),
              patch.object(module, 'chat_with_channel', new_callable=AsyncMock) as chat,
              TestClient(module.app) as client):
            def request(raw):
                chat.return_value = raw
                return client.post('/api/projects/test/design-directions', json={'page_id': 'home', 'language': 'zh'}, headers={
                    'X-Frontloom-Text-Base-Url': 'https://relay.test', 'X-Frontloom-Text-Key': 'key',
                    'X-Frontloom-Text-Model': 'browser-model', 'X-Frontloom-Text-Protocol': 'anthropic',
                })

            for payload in ({'directions': items}, items):
                response = request(json.dumps(payload))
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(chat.await_args.args[1], ('https://relay.test', 'key', 'browser-model', 'anthropic'))
                self.assertEqual(response.json()['directions'], [item | {'suitable_for': '；'.join(scenarios)} for item in items])
            mixed = [items[0] | {'suitable_for': [' 书店 ', '', None, '阅读']}, *items[1:]]
            self.assertEqual(request(json.dumps(mixed)).json()['directions'][0]['suitable_for'], '书店；阅读')
            for raw, reason in [
                ('{', 'line 1'), ('{}', 'expected array'), ('[]', 'expected exactly three'),
                (json.dumps([None, *items[1:]]), 'directions[0]: expected object'),
                (json.dumps([items[0] | {'prompt': ' '}, *items[1:]]), 'directions[0].prompt'),
                (json.dumps([items[0] | {'suitable_for': [' ', None]}, *items[1:]]), 'directions[0].suitable_for'),
            ]:
                with self.subTest(reason=reason):
                    self.assertEqual(request(raw).status_code, 502)
                    log = next((Path(tmp) / 'logs').glob('run-*.jsonl'))
                    row = json.loads(log.read_text().splitlines()[-1])
                    self.assertEqual((row['stage'], row['event'], row['http_status']), ('directions', 'finished', 502))
                    self.assertTrue(row['error'])
                    self.assertIn(reason, row['validation_error'])

    def test_design_rules_conflict_decisions_and_ai_directions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), TestClient(module.app) as client:
                project_id = client.post("/api/projects", json={"path": tmp}).json()["id"]
                module.store(project_id, {
                    "analysis": {"design_brief": "Shared nav: navy", "scope": "full"},
                    "pages": [{"id": "home", "title": "Home", "path": "/", "selected": True, "document": "Home page requirements"}],
                    "artifacts": [{"id": "draft", "page_id": "home", "filename": "draft.png", "approved": True, "reviewed_revision": "rev"}],
                })
                saved = client.patch(f"/api/projects/{project_id}/design-rules", json={"preservation_rules": ["Keep top nav"], "creative_freedom": "Hero area", "strictness": "strict"})
                self.assertEqual(saved.status_code, 200, saved.text)
                stored = client.get(f"/api/projects/{project_id}").json()
                self.assertEqual(stored["pages"][0]["preservation_rules"], ["Keep top nav"])
                self.assertEqual(stored["analysis"]["preservation_rules"], ["Keep top nav"])
                added = client.post("/api/pages", json={"project_id": project_id, "title": "About", "path": "/about"})
                self.assertEqual(added.status_code, 200)
                self.assertEqual(added.json()["preservation_rules"], ["Keep top nav"])
                self.assertEqual(stored["analysis"]["creative_freedom"], "Hero area")
                prompt = module.design_prompt(stored, "home", "")
                self.assertIn("Keep top nav", prompt)
                self.assertIn("Hero area", prompt)
                exception = client.post(f"/api/projects/{project_id}/design-conflicts", json={"page_id": "home", "element": "navigation", "contract": "nav is navy", "design": "nav is green", "decision": "page_exception"})
                self.assertEqual(exception.status_code, 200, exception.text)
                updated = client.get(f"/api/projects/{project_id}").json()
                self.assertEqual(updated["pages"][0]["design_overrides"][0]["element"], "navigation")
                contract = client.post(f"/api/projects/{project_id}/design-conflicts", json={"page_id": "home", "element": "navigation", "contract": "nav is navy", "design": "nav is green", "decision": "update_contract"})
                self.assertEqual(contract.status_code, 200, contract.text)
                updated = client.get(f"/api/projects/{project_id}").json()
                self.assertFalse(updated["artifacts"][0]["approved"])
                self.assertIn("Confirmed contract update", updated["analysis"]["design_brief"])
                directions = {"directions": [{"name": f"Direction {i}", "style": "Editorial", "layout": "Top navigation", "suitable_for": "Content", "prompt": f"Prompt {i}"} for i in range(3)]}
                with patch.object(module, "channel", return_value=("https://relay.test", "key", "model", "openai")), patch.object(module, "chat_with_channel", new_callable=AsyncMock, return_value=json.dumps(directions)):
                    response = client.post(f"/api/projects/{project_id}/design-directions", json={"page_id": "home", "language": "en"})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(len(response.json()["directions"]), 3)

    def test_page_brief_compacts_large_inventory_and_persists_in_one_model_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = b'<main>Connect a project</main>'
            (root / 'index.html').write_bytes(source)
            reference = {'path': 'index.html', 'sha256': sha256(source).hexdigest()}
            observations = [f'全站界面的其他样式观察 {i} ' + '细节' * 55 for i in range(150)]
            relevant = '连接项目：提供目录选择和权限检查。'
            facts = {field: [*observations, relevant, relevant] for field in module.page_analysis.FACTS}
            generated = '# 连接项目\n\n选择目录，检查权限。'
            chat = AsyncMock(return_value=generated)
            with (
                patch.object(module.settings, 'allowed_project_roots', tmp),
                patch.object(module.settings, 'data_dir', root / 'data'),
                patch.object(module, 'chat', chat),
                TestClient(module.app) as client,
            ):
                project_id = client.post('/api/projects', json={'path': tmp}).json()['id']
                page = {'id': 'connect', 'title': '连接项目', 'path': '/', 'document': '已编辑的文档',
                        'design_notes': '保留可见焦点', 'evidence_refs': [reference], **facts}
                analysis = {'scope': 'full', 'inventory_confirmed': True, 'design_brief': '保留共享规则'}
                module.store(project_id, {'analysis': analysis, 'pages': [page]})
                response = client.post(f'/api/pages/{project_id}/connect/document',
                                       json={'language': 'zh', 'mode': 'refine', 'style_notes': '保留键盘导航'})
                self.assertEqual(response.status_code, 200, response.text)
                chat.assert_awaited_once()
                prompt = json.loads(chat.await_args.args[0][1]['content'])
                self.assertEqual(prompt['page']['document'], page['document'])
                self.assertEqual(prompt['page']['design_notes'], page['design_notes'])
                self.assertEqual(prompt['page']['evidence_refs'], [reference])
                self.assertEqual(prompt['shared_design_brief'], analysis['design_brief'])
                self.assertEqual(prompt['user_style_direction']['refinement_ideas'], '保留键盘导航')
                for field in facts:
                    self.assertEqual(prompt['page'][field].count(relevant), 1)
                    self.assertLess(len(prompt['page'][field]), len(facts[field]))
                saved = client.get(f'/api/projects/{project_id}').json()['pages'][0]
                self.assertEqual(saved['document'], generated)
                self.assertEqual(response.json()['document'], saved['document'])
                self.assertEqual(response.json()['brief_revision'], saved['brief_revision'])
                self.assertEqual(saved['features'], page['features'])

    def test_slow_regeneration_of_long_page_brief_preserves_original_and_saves_after_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            release = Event()
            original = '# 原简报\n\n' + ('用户保存的要求。\n' * 2600) + '末尾的手工编辑。'

            async def chat(*args):
                if not await asyncio.to_thread(release.wait, 5):
                    raise AssertionError('The test did not release the pending model call')
                return '新增要求：显示保存失败状态。'

            mock_chat = AsyncMock(side_effect=chat)
            with (
                patch.object(module.settings, 'data_dir', Path(tmp)),
                patch.object(module, 'chat', mock_chat),
                patch.object(module, 'PAGE_BRIEF_INLINE_SECONDS', 0),
                patch.object(module, 'page_brief_jobs', {}),
                TestClient(module.app) as client,
            ):
                project = client.post('/api/projects/scratch', json={'title': '首页', 'purpose': '展示产品入口'}).json()
                project_id = project['id']
                page_id = project['pages'][0]['id']
                page_url = f'/api/pages/{project_id}/{page_id}'
                saved_before = client.patch(page_url, json={'document': original})
                self.assertEqual(saved_before.status_code, 200, saved_before.text)
                url = f'{page_url}/document'
                started = client.post(url, json={'mode': 'refine'})
                self.assertEqual(started.status_code, 202)
                job_id = started.json()['job_id']
                status_url = f'{url}/jobs/{job_id}'
                self.assertEqual(client.get(status_url).status_code, 202)
                self.assertEqual(client.post(url, json={'mode': 'refine'}).json()['job_id'], job_id)
                with TestClient(module.app) as other:
                    self.assertEqual(other.get(status_url).status_code, 404)
                self.assertEqual(client.get(f'/api/projects/{project_id}').json()['pages'][0]['document'], original)
                release.set()
                deadline = time.monotonic() + 3
                while (finished := client.get(status_url)).status_code == 202 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(finished.status_code, 200, finished.text)
                saved = client.get(f'/api/projects/{project_id}').json()['pages'][0]
                self.assertEqual(saved['document'], '新增要求：显示保存失败状态。')
                self.assertNotIn('## 本次简报更新', saved['document'])
                self.assertEqual(saved['previous_document'], original)
                self.assertEqual(saved['document_origin'], 'ai')
                self.assertNotEqual(saved['brief_revision'], saved_before.json()['brief_revision'])
                self.assertEqual(finished.json()['document'], saved['document'])
                self.assertEqual(finished.json()['brief_revision'], saved['brief_revision'])
                mock_chat.assert_awaited_once()
                prompt = mock_chat.await_args.args[0]
                self.assertLessEqual(module.size(prompt), module.DOCUMENT_LIMIT)
                excerpt = json.loads(prompt[1]['content'])['page']['document_excerpt']
                self.assertIn('# 原简报', excerpt)
                self.assertNotIn('末尾的手工编辑', prompt[1]['content'])
                logs = next((Path(tmp) / 'logs').glob('run-*.jsonl')).read_text().splitlines()
                rows = [json.loads(line) for line in logs]
                trace = next(row for row in rows if row.get('job_id') == job_id and row['event'] == 'finished')
                self.assertIsNone(trace['error'])
                self.assertGreater(trace['write_ms'], 0)

    def test_brief_canvas_import_and_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            mock_chat = AsyncMock(return_value="# 首页\n\n展示产品入口。")
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module, "chat", mock_chat),
            ):
                client = TestClient(module.app)
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                module.store(project, {"analysis": {"scope": "full", "product_brief": "A product", "design_system": {"palette": "green"}, "summary": "Shop workflow", "journeys": [{"title": "Find and buy", "steps": []}], "pages": [{"title": "Home", "path": "/", "features": ["Search"]}]}})
                page = client.post("/api/pages", json={"project_id": project, "title": "首页", "path": "/"}).json()["id"]
                module.store(project, {"pages": [{"id": page, "title": "首页", "path": "/", "document": "展示产品入口。", "selected": True, "features": ["搜索"]}]})
                confirmation = client.post(f"/api/projects/{project}/inventory-scope", json={"selected_page_ids": [page]})
                self.assertEqual(confirmation.status_code, 200, confirmation.text)
                design = {"project_id": project, "page_id": page, "prompt": "Readable contrast"}
                self.assertEqual(client.post("/api/designs/prompt", json=design).status_code, 200)
                self.assertEqual(client.post(f"/api/pages/{project}/{page}/document", json={}).status_code, 200)
                before = client.get(f"/api/projects/{project}").json()["pages"][0]["brief_revision"]
                drafted = client.post(f"/api/projects/{project}/design-brief", json={"language": "zh"})
                self.assertEqual(drafted.status_code, 200, drafted.text)
                self.assertIn("pages", mock_chat.await_args.args[0][1]["content"])
                self.assertIn("Find and buy", mock_chat.await_args.args[0][1]["content"])
                self.assertIn("Evidence-based design tokens", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("Shared component contracts", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("Source-backed redesign", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("Do not add an unsupported sidebar", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("source_evidence_excerpts", mock_chat.await_args.args[0][1]["content"])
                self.assertIn("<main>Demo</main>", mock_chat.await_args.args[0][1]["content"])
                after = client.get(f"/api/projects/{project}").json()["pages"][0]["brief_revision"]
                self.assertNotEqual(before, after)
                brief = client.post(f"/api/pages/{project}/{page}/document", json={"language": "zh"})
                self.assertEqual(brief.status_code, 200)
                self.assertIn("Simplified Chinese", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("Source-backed redesign", mock_chat.await_args.args[0][0]["content"])
                self.assertIn("avatar/notifications", mock_chat.await_args.args[0][0]["content"])
                page_brief_context = json.loads(mock_chat.await_args.args[0][1]["content"])
                self.assertEqual(page_brief_context["shared_design_brief"], drafted.json()["design_brief"])
                prompt = client.post("/api/designs/prompt", json=design).json()["prompt"]
                self.assertIn(drafted.json()["design_brief"], prompt)
                self.assertIn(brief.json()["document"], prompt)
                self.assertIn(design["prompt"], prompt)
                self.assertEqual(client.post(f"/api/designs/import/{project}/{page}", content=b"invalid").status_code, 422)
                image = io.BytesIO()
                Image.new("RGB", (8, 8)).save(image, format="PNG")
                imported = client.post(f"/api/designs/import/{project}/{page}", content=image.getvalue())
                self.assertEqual(imported.status_code, 200)
                self.assertEqual(client.post(f"/api/artifacts/{project}/{imported.json()['id']}/approve").status_code, 200)
                exported = client.get(f"/api/export/{project}")
                self.assertEqual(exported.status_code, 200)
                with zipfile.ZipFile(io.BytesIO(exported.content)) as bundle:
                    self.assertIn(f"docs/{page}-{page}.md", bundle.namelist())
                    self.assertIn(f"designs/{imported.json()['filename']}", bundle.namelist())

                original = imported.json()
                revised_request = design | {"base_artifact_id": original["id"], "prompt": "Only enlarge the heading"}
                page_url = f"/api/pages/{project}/{page}"
                updated = client.patch(page_url, json={"document": "# 首页\n\n也显示最近更新。"}).json()
                approval_url = f"/api/artifacts/{project}/{original['id']}/approve"
                self.assertEqual(client.post(approval_url, json={"brief_revision": brief.json()["brief_revision"]}).status_code, 409)
                approved_zip = f"/api/export/{project}?approved_only=true"
                with zipfile.ZipFile(io.BytesIO(client.get(approved_zip).content)) as bundle:
                    self.assertEqual(bundle.namelist(), ["project.json"])
                self.assertEqual(client.post("/api/designs/prompt", json=revised_request | {"prompt": ""}).status_code, 422)
                self.assertIn("Follow the shared visual contract exactly", prompt)
                self.assertIn("source of truth for all shared controls and tokens", prompt)
                self.assertNotIn("visual direction board", prompt)
                self.assertEqual(client.post("/api/design-directions/" + project).status_code, 404)
                self.assertEqual(client.post(f"/api/designs/prompt", json=revised_request | {"page_id": "direction"}).status_code, 404)
                edited_response = module.httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(image.getvalue()).decode()}]})
                upstream = AsyncMock()

                async def edit(method, url, *, headers, data, files):
                    self.assertEqual(method, "POST")
                    self.assertTrue(url.endswith("/images/edits"))
                    self.assertEqual(files["image"][1].read(), client.get(original["url"]).content)
                    self.assertIn(updated["document"], data["prompt"])
                    self.assertIn(revised_request["prompt"], data["prompt"])
                    return edited_response

                upstream.__aenter__.return_value.request.side_effect = edit
                with patch.object(module.settings, "model_api_key", "test-only"), patch.object(module.settings, "image_model_api_key", "test-only"), patch.object(module.httpx, "AsyncClient", return_value=upstream):
                    revision_result = client.post("/api/designs/generate", json=revised_request)
                self.assertEqual(revision_result.status_code, 200)
                revision = revision_result.json()
                self.assertEqual(revision["base_artifact_id"], original["id"])
                self.assertFalse(revision["approved"])
                self.assertNotEqual(revision["filename"], original["filename"])
                self.assertEqual(revision["brief_revision"], updated["brief_revision"])
                self.assertEqual(client.post(f"/api/artifacts/{project}/{revision['id']}/approve", json={"brief_revision": updated["brief_revision"]}).status_code, 200)
                with zipfile.ZipFile(io.BytesIO(client.get(approved_zip).content)) as bundle:
                    self.assertIn(f"designs/{revision['filename']}", bundle.namelist())
                    self.assertNotIn(f"designs/{original['filename']}", bundle.namelist())
                    manifest = json.loads(bundle.read("project.json"))
                    self.assertTrue(manifest["artifacts"][0]["approval_current"])
                    self.assertEqual(bundle.read(f"docs/{page}-{page}.md").decode(), updated["document"])
                with zipfile.ZipFile(io.BytesIO(client.get(f"/api/export/{project}").content)) as bundle:
                    self.assertIn(f"designs/{original['filename']}", bundle.namelist())
                    self.assertIn(f"designs/{revision['filename']}", bundle.namelist())

    def test_page_implementation_context_has_no_artificial_source_byte_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "frontend/static/scripts").mkdir(parents=True)
            files = {
                "frontend/static/app.js": "A" * 1_200_000,
                "frontend/static/index.html": "H" * 80_000,
                "frontend/static/style.css": "C" * 100_000,
                "frontend/static/scripts/canvas.js": "V" * 20_000,
            }
            for name, text in files.items():
                (root / name).write_text(text)
            page = {"id": "canvas", "path": "/#canvas", "evidence": ["frontend/static/app.js：设计画布逻辑", "frontend/static/scripts/canvas.js：画布交互"]}
            source = module.implementation_sources(root, list(files), [page])
            owners = module.implementation_source_owners(source, [page])
            context = module.page_implementation_context(source, page, owners)
            self.assertEqual(set(source), set(files))
            self.assertLessEqual(len(context["frontend/static/app.js"]), module.MAX_JS_CONTEXT_CHARS + 64)
            self.assertLessEqual(len(context["frontend/static/scripts/canvas.js"]), module.MAX_JS_CONTEXT_CHARS + 64)
            self.assertNotEqual(context, source)
            self.assertIn("source continues", context["frontend/static/app.js"])
            self.assertIn("source continues", context["frontend/static/scripts/canvas.js"])
            with self.assertRaises(module.HTTPException) as error:
                module.page_implementation_context({"frontend/static/app.js": files["frontend/static/app.js"]}, page, owners)
            self.assertIn("unavailable in project inventory", error.exception.detail)

    def test_implementation_sources_include_every_selected_page_evidence_file(self):

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "frontloom/static").mkdir(parents=True)
            (root / "frontloom/static/app.js").write_text("A" * 76_000)
            (root / "frontloom/static/index.html").write_text("H" * 33_000)
            (root / "frontloom/static/style.css").write_text("C" * 22_000)
            (root / "frontloom/static/vendor.js").write_text("V" * 30_000)
            pages = [
                {"id": "home", "path": "/", "evidence": ["frontloom/static/index.html：工作台标题", "frontloom/static/style.css：入口样式"]},
                {"id": "inventory", "path": "/inventory", "evidence": ["frontloom/static/app.js：页面盘点"]},
                {"id": "canvas", "path": "/canvas", "evidence": ["frontloom/static/vendor.js：画布"]},
            ]
            source = module.implementation_sources(root, [
                "frontloom/static/app.js", "frontloom/static/index.html",
                "frontloom/static/style.css", "frontloom/static/vendor.js",
            ], pages)
            self.assertEqual(set(source), {"frontloom/static/app.js", "frontloom/static/index.html", "frontloom/static/style.css", "frontloom/static/vendor.js"})
            self.assertLessEqual(sum(len(text.encode()) for text in source.values()), 220_000)
            self.assertEqual(module.page_evidence_paths(pages[0]), {"frontloom/static/index.html", "frontloom/static/style.css"})
            owners = module.implementation_source_owners(source, pages)
            shared_shell = {"frontloom/static/index.html", "frontloom/static/app.js", "frontloom/static/style.css"}
            for page in pages:
                self.assertEqual(set(module.page_implementation_context(source, page, owners)), shared_shell | module.page_evidence_paths(page))

    def test_directory_index_aliases_in_multi_html_project(self):
        one, two = "components/OnePanel.vue", "components/TwoPanel.vue"
        index_panel = "components/IndexPanel.vue"
        other, guide = "src/pages/two.html", "public/guide/index.html"
        source = dict.fromkeys(("index.html", "404.html", "OnePanel.html", other, guide, one, two, index_panel), "source")
        expected = {
            "/404.html": {"404.html"},
            "/OnePanel.html#/two": {"OnePanel.html", two},
            "/#/index": {"index.html", index_panel},
            "/two": {other, two},
            "/two.html#one": {other, one},
            "/two.html#/one": {other, one},
            "/guide/#/two": {guide, two},
            "/guide/index.html#one": {guide, one},
            "/index.html?layout=wide#/two?tab=recent": {"index.html", two},
        }
        for entry in ("", "/", "index.html", "/index.html", "./index.html"):
            for suffix in ("", "#", "#/"):
                if entry or suffix:
                    expected[entry + suffix] = {"index.html"}
            for separator in ("#", "#/"):
                for slug, panel in (("one", one), ("two", two)):
                    expected[entry + separator + slug] = {"index.html", panel}
        pages = [{"id": str(i), "path": path, "title": path} for i, path in enumerate(expected)]
        owners = module.implementation_source_owners(source, pages)
        for page in pages:
            with self.subTest(route=page["path"]):
                context = module.page_implementation_context(source, page, owners)
                self.assertEqual(set(context), expected[page["path"]])

    def test_page_sources_follow_routes_components_and_keep_shared_or_unknown_files(self):
        shared = {"src/components/Nav.vue", "src/common/theme.css", "src/utils/date.ts", "base.scss", "unclassified.js"}
        pages = [
            {"id": "account", "path": "/account/settings/", "panelId": "profilePanel",
             "evidence": ["src/common/theme.css: colors", "legacy.js：设置", "toolbar.js"]},
            {"id": "history", "path": "/#/account/settings/history?tab=recent", "evidence": ["toolbar.js"]},
            {"id": "settings", "path": "/settings"},
            {"id": "help", "path": "/help.html#faq"},
        ]
        account = "src/pages/account/Settings/index.tsx"
        scoped_style = "src/pages/account/Settings/fields.module.scss"
        history = "src/app/account/settings/history/page.tsx"
        settings = "src/routes/settings/+page.svelte"
        panel = "src/components/ProfilePanel.vue"
        help_page = "public/help.html"
        source = dict.fromkeys(shared | {account, scoped_style, history, settings, panel, help_page, "legacy.js", "toolbar.js"}, "source")
        owners = module.implementation_source_owners(source, pages)
        expected = [
            {account, scoped_style, panel, "legacy.js", "toolbar.js"},
            {history, scoped_style, "toolbar.js"},
            {settings}, {help_page},
        ]
        for page, private_files in zip(pages, expected):
            with self.subTest(page=page["id"]):
                self.assertEqual(set(module.page_implementation_context(source, page, owners)), shared | private_files)
        with self.assertRaises(module.HTTPException) as error:
            module.page_implementation_context({account: "source"}, {"id": "unknown", "title": "其他"}, owners)
        self.assertEqual(error.exception.status_code, 422)

    def test_page_scoped_implementation_requires_real_page_coverage_and_rejects_style_injection(self):
        source = {"app.js": "const app = true;\n"}
        response = json.dumps({
            "coverage": {"page_id": "page-a", "component": "Home view", "files": ["app.js"], "summary": "Restructure the homepage hero.", "consistency": "Shared button and navigation tokens retained."},
            "edits": [{"path": "app.js", "old": "const app = true;", "new": "const styles = document.createElement('style');"}],
        })
        with self.assertRaisesRegex(ValueError, "runtime global styles"):
            module.apply_page_model_edits(response, source, "page-a")
        wrong_page = json.dumps({
            "coverage": {"page_id": "page-b", "component": "Home view", "files": ["app.js"], "summary": "Change the homepage.", "consistency": "Shared controls retained."},
            "edits": [{"path": "app.js", "old": "const app = true;", "new": "const app = false;"}],
        })
        _, repaired_coverage = module.apply_page_model_edits(wrong_page, source, "page-a")
        self.assertEqual(repaired_coverage["page_id"], "page-a")
        without_consistency = json.dumps({
            "coverage": {"page_id": "page-a", "component": "Home view", "files": ["app.js"], "summary": "Change the homepage component."},
            "edits": [{"path": "app.js", "old": "const app = true;", "new": "const app = false;"}],
        })
        changes, coverage = module.apply_page_model_edits(without_consistency, source, "page-a")
        self.assertEqual(changes["app.js"], "const app = false;\n")
        self.assertEqual(coverage["consistency"], "")
        valid = json.dumps({
            "coverage": {"page_id": "page-a", "component": "Home view", "files": ["app.js"], "summary": "Change the homepage component.", "consistency": "Shared controls retained."},
            "edits": [{"path": "app.js", "old": "const app = true;", "new": "const app = false;"}],
        })
        with self.assertRaisesRegex(ValueError, "omitted from model context"):
            module.apply_page_model_edits(valid, source, "page-a", {"index.html"})

    def test_approved_design_proposal_writes_only_after_review_and_rejects_stale_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            queue = root / "deploy"
            queue.mkdir()
            source = root / "index.html"
            css_source = root / "style.css"
            css_original = ":root {\n  --brand: #123456;\n}\n" + ".noise { color: red; }\n" * 1000
            css_source.write_text(css_original)
            original = '<link rel="stylesheet" href="style.css"><main>Demo</main>\n'
            source.write_text(original)
            reply = AsyncMock()
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "writable_project_roots", tmp),
                patch.object(module.settings, "deployment_projects", f"{tmp}=fixture"),
                patch.object(module.settings, "deployment_queue", queue),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module.settings, "allow_browser_channel", True),
                patch.object(module, "relay_addresses", return_value=["93.184.216.34"]),
                patch.object(module, "chat_with_channel", reply),
                TestClient(module.app) as client,
            ):
                project = client.post("/api/projects", json={"path": tmp, "writable": False}).json()["id"]
                module.store(project, {"analysis": {"design_brief": "Shared design system for all pages."}})
                plan_url = f"/api/implementation/{project}/plan"
                apply_url = f"/api/implementation/{project}/apply"
                self.assertEqual(client.post(apply_url, json={"token": "unused"}).status_code, 403)
                self.assertEqual(client.post("/api/projects", json={"path": tmp, "writable": True}).status_code, 200)
                self.assertTrue(client.get("/api/projects").json()[0]["writable"])
                page = client.post("/api/pages", json={"project_id": project, "title": "Home"}).json()["id"]
                reply.side_effect = [
                    json.dumps({"coverage": {"page_id": page, "component": "Home markup", "files": ["missing.css"], "summary": "Update the page hero", "consistency": "Shared controls retained."},
                                "edits": [{"path": "missing.css", "old": "stale", "new": "wrong"}]}),
                    json.dumps({"coverage": {"page_id": page, "component": "Home markup and shared theme", "files": ["index.html", "style.css"], "summary": "Add the designed hero layout and accent color", "consistency": "Shared navigation and button rules retained."},
                                "edits": [{"path": "index.html", "old": '<main>Demo</main>', "new": '<main class="hero">Demo</main>'},
                                         {"path": "style.css", "old": "--brand: #123456;", "new": "--brand: #abcdef;"}]}),
                ]
                client.patch(f"/api/pages/{project}/{page}", json={"document": "# Homepage"})
                notes_response = client.patch(f"/api/pages/{project}/{page}", json={"design_notes": "Use a compact header"})
                self.assertEqual(notes_response.json()["design_notes"], "Use a compact header")
                artifact_plan = [{"title": "Home", "page_ids": [page], "reason": "Generate a homepage design."}]
                module.store(project, {"analysis": {"design_brief": "Shared design system for all pages.",
                                                    "image_plan": artifact_plan}})
                self.assertFalse(module.project_record(project)["artifacts"])
                needs_approval = client.post(plan_url)
                self.assertEqual(needs_approval.status_code, 409)
                self.assertIn("Approve a current design", needs_approval.json()["detail"])
                reply.assert_not_awaited()
                image = io.BytesIO()
                Image.new("RGB", (8, 8)).save(image, format="PNG")
                artifact = client.post(f"/api/designs/import/{project}/{page}", content=image.getvalue()).json()
                self.assertEqual(client.post(plan_url).status_code, 409)
                self.assertEqual(client.post(f"/api/artifacts/{project}/{artifact['id']}/approve").status_code, 200)
                jobs_url = f"/api/implementation/{project}/jobs"
                headers = {"X-Frontloom-text-Base-Url": "https://relay.example/v1", "X-Frontloom-text-Key": "test-key",
                           "X-Frontloom-text-Model": "browser-model", "X-Frontloom-text-Protocol": "responses"}
                with (
                    patch.object(module, "chat_with_channel", side_effect=module.HTTPException(503, "Relay unavailable")),
                    self.assertLogs(module.__name__, level="WARNING") as logs,
                ):
                    self.assertEqual(client.post(jobs_url, headers=headers).status_code, 202)
                    for _ in range(100):
                        failed = client.get(jobs_url).json()
                        if failed["status"] != "running":
                            break
                        time.sleep(0.01)
                    self.assertEqual(failed["status"], "failed", failed)
                    self.assertIn("模型服务暂时不可用", failed["detail"])
                    self.assertNotIn("Relay unavailable", failed["detail"])
                self.assertIn("http_status=503", "\n".join(logs.output))
                self.assertNotIn("test-key", "\n".join(logs.output))
                response = client.post(jobs_url, headers=headers, json={'previous_batch': failed['batch_id']})
                self.assertEqual(response.status_code, 202, response.text)
                for _ in range(100):
                    result = client.get(jobs_url).json()
                    if result["status"] != "running":
                        break
                    time.sleep(0.01)
                self.assertEqual(result["status"], "ready", result)
                proposal = result["proposal"]
                self.assertEqual(reply.await_count, 2)
                for call in reply.await_args_list:
                    self.assertEqual(call.args[1], ("https://relay.example/v1", "test-key", "browser-model", "responses"))
                implementation_instructions = reply.await_args_list[0].args[0][0]["content"]
                self.assertIn("Implement ONE approved page at a time", implementation_instructions)
                self.assertIn("PRECEDENCE RULE", implementation_instructions)
                self.assertIn("Shared visual contract (authoritative for every page)", implementation_instructions)
                self.assertNotIn("coverage.consistency", implementation_instructions)
                messages = reply.await_args_list[0].args[0]
                text = '\n'.join(message['content'] for message in messages)
                self.assertEqual(text.count(module.DESIGN_CONTRACT_GUIDE), 1)
                self.assertEqual(text.count('Shared design system for all pages.'), 1)
                self.assertNotIn('cdn.jsdelivr.net', text)
                self.assertIn('prefers-reduced-motion', text)
                self.assertNotIn('Render a production-quality', text)
                self.assertIn("页面级方案未通过检查", reply.await_args.args[0][-1]["content"])
                self.assertTrue(reply.await_args.kwargs["images"])
                self.assertEqual(proposal["coverage"][0]["page_id"], page)
                self.assertIn("Add the designed hero layout", proposal["coverage"][0]["summary"])
                self.assertIn("Shared navigation and button rules retained.", proposal["coverage"][0]["consistency"])
                self.assertIn('<main class="hero">Demo</main>', proposal["diff"])
                self.assertEqual(source.read_text(), original)
                source.write_text("Changed externally")
                self.assertEqual(client.post(apply_url, json={"token": proposal["token"]}).status_code, 409)
                self.assertEqual(source.read_text(), "Changed externally")
                self.assertEqual(css_source.read_text(), css_original)
                source.write_text(original)
                conflicted_project = module.project_record(project)
                conflicted_project["pages"][0]["conflicts"] = [{"element": "navigation", "contract": "nav navy", "design": "nav green"}]
                module.store(project, {"pages": conflicted_project["pages"]})
                self.assertEqual(module.project_record(project)["pages"][0]["conflicts"][0]["element"], "navigation")
                with patch.object(module, "chat", new_callable=AsyncMock, return_value=json.dumps({
                    "index.html": "<main>Unreviewed content</main>",
                    "style.css": ":root { --brand: red; }",
                })) as polish:
                    applied = client.post(apply_url, json={"token": proposal["token"]})
                self.assertEqual(applied.status_code, 200, applied.text)
                polish.assert_not_called()
                self.assertEqual(reply.await_count, 2)
                receipt = applied.json()
                self.assertEqual(receipt["files"], ["index.html", "style.css"])
                self.assertEqual([item["page_id"] for item in receipt["pages"]], [page])
                deployment_url = f"/api/implementation/{project}/deploy"
                self.assertEqual(client.post(deployment_url, json={"token": "unverified"}).status_code, 403)
                deployment = client.post(deployment_url, json={"token": receipt["deployment_token"]})
                self.assertEqual(deployment.status_code, 202)
                job = deployment.json()["job"]
                self.assertEqual((queue / "pending").read_text(), f"{job} fixture\n")
                self.assertEqual(client.get(f"/api/deployments/{job}").json(), {"status": "queued"})
                self.assertEqual(source.read_bytes(), b'<link rel="stylesheet" href="style.css"><main class="hero">Demo</main>\n')
                self.assertEqual(css_source.read_bytes(), css_original.replace("--brand: #123456;", "--brand: #abcdef;").encode("utf-8"))
                self.assertEqual(client.post(apply_url, json={"token": proposal["token"]}).status_code, 409)

    def test_readonly_project_can_generate_proposal_but_cannot_write_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source_root = root / "source"
            source_root.mkdir()
            source = source_root / "index.html"
            source.write_text("<main>Before</main>\n")
            response = json.dumps({
                "coverage": {
                    "page_id": "page-placeholder", "component": "main", "files": ["index.html"],
                    "summary": "Update the approved page layout.",
                    "consistency": "Shared navigation and buttons remain consistent.",
                    "self_check": {key: {"status": "passed", "detail": "Checked."} for key in
                                   ("shared_contract", "page_layout", "file_scope", "component_reuse")},
                },
                "edits": [{"path": "index.html", "old": "<main>Before</main>", "new": "<main>After</main>"}],
            })
            progress = {}
            reply = AsyncMock()
            with (
                patch.object(module.settings, "allowed_project_roots", str(source_root)),
                patch.object(module.settings, "writable_project_roots", ""),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module, "implementation_progress", progress),
                patch.object(module, "channel", return_value=("https://relay.example/v1", "test-key", "test-model", "responses")),
                patch.object(module, "chat_with_channel", new=reply),
                TestClient(module.app) as client,
            ):
                project = client.post("/api/projects", json={"path": str(source_root)}).json()["id"]
                page_id = client.post("/api/pages", json={"project_id": project, "title": "Home", "path": "/"}).json()["id"]
                implementation_url = f"/api/implementation/{project}"
                response_payload = json.loads(response)
                response_payload["coverage"]["page_id"] = page_id
                reply.return_value = json.dumps(response_payload)
                module.store(project, {"analysis": {"design_brief": "Shared design contract."}})
                saved = client.patch(f"/api/pages/{project}/{page_id}", json={"document": "# Home requirements"})
                self.assertEqual(saved.status_code, 200, saved.text)
                image = io.BytesIO()
                Image.new("RGB", (8, 8)).save(image, format="PNG")
                imported = client.post(f"/api/designs/import/{project}/{page_id}", content=image.getvalue(),
                                       headers={"Content-Type": "image/png"})
                self.assertEqual(imported.status_code, 200, imported.text)
                self.assertEqual(client.post(f"{implementation_url}/jobs").status_code, 409)
                approved = client.post(f"/api/artifacts/{project}/{imported.json()['id']}/approve")
                self.assertEqual(approved.status_code, 200, approved.text)
                # A fresh progress map reproduces the first request, before any ETA record exists.
                result = client.post(f"{implementation_url}/plan")
                self.assertEqual(result.status_code, 200, result.text)
                self.assertIn("After", result.json()["diff"])
                self.assertEqual(len(progress), 1)

                self.assertEqual(client.post(f"{implementation_url}/jobs").status_code, 409)
                started = client.post(f"{implementation_url}/jobs", json={'replace_token': result.json()['token']})
                self.assertEqual(started.status_code, 202, started.text)
                for _ in range(100):
                    status = client.get(f"{implementation_url}/jobs").json()
                    if status["status"] != "running":
                        break
                    time.sleep(0.01)
                self.assertEqual(status["status"], "ready", status)
                self.assertIn("After", status["proposal"]["diff"])
                self.assertEqual(client.post(f"{implementation_url}/apply", json={"token": status["proposal"]["token"]}).status_code, 403)
                self.assertEqual(client.post(f"{implementation_url}/restore").status_code, 403)
                self.assertEqual(source.read_text(), "<main>Before</main>\n")
                with patch.object(module.settings, "allowed_project_roots", str(root / "other")):
                    self.assertEqual(client.post(f"{implementation_url}/jobs").status_code, 400)

    def test_implementation_job_stuck_at_model_request_can_time_out_and_be_cancelled(self):
        async def stalled_relay(*args, **kwargs):
            await module.asyncio.Event().wait()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project_id = "0123456789ab"
            source = root / "index.html"
            source.write_text("<main>Before</main>")
            image = root / "data" / "projects" / project_id / "design.png"
            image.parent.mkdir(parents=True)
            Image.new("RGB", (8, 8)).save(image)
            project = {"pages": [{"id": "home", "title": "Home", "path": "/", "selected": True}]}
            designs = [{"id": "design", "page_id": "home", "filename": image.name}]
            relay = AsyncMock(side_effect=stalled_relay)
            jobs_url = f"/api/implementation/{project_id}/jobs"
            with (
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module.settings, "isolate_browser_workspaces", False),
                patch.object(module, "project_record", return_value=project),
                patch.object(module, "implementation_project", return_value=(project, root, designs)),
                patch.object(module, "implementation_jobs", {}),
                patch.object(module, "implementation_progress", {}),
                patch.object(module, "channel", return_value=("https://relay.example/v1", "test-key", "test-model", "openai")),
                patch.object(module, "send_relay", relay),
                TestClient(module.app) as client,
            ):
                with patch.object(module, "IMPLEMENTATION_PAGE_TIMEOUT_SECONDS", 0):
                    self.assertEqual(client.post(jobs_url).status_code, 202)
                    for _ in range(100):
                        status = client.get(jobs_url).json()
                        if status["status"] != "running":
                            break
                        time.sleep(0.01)
                    self.assertEqual(status["status"], "failed", status)
                    self.assertIn("响应超时", status["detail"])
                    relay.assert_not_awaited()

                with patch.object(module, "IMPLEMENTATION_PAGE_TIMEOUT_SECONDS", 0.05):
                    self.assertEqual(client.post(jobs_url, json={'previous_batch': status['batch_id']}).status_code, 202)
                    for _ in range(100):
                        status = client.get(jobs_url).json()
                        if status["status"] != "running":
                            break
                        time.sleep(0.01)
                    self.assertEqual(status["status"], "failed", status)
                    self.assertIn("响应超时", status["detail"])
                    relay.assert_awaited_once()

                self.assertEqual(status['reason'], 'result_unknown')
                self.assertEqual(client.post(jobs_url).status_code, 409)
                self.assertEqual(client.post(jobs_url, json={'previous_batch': status['batch_id']}).status_code, 409)
                relay.assert_awaited_once()
                retry = {'previous_batch': status['batch_id'], 'confirm_unknown': True}
                self.assertEqual(client.post(jobs_url, json=retry).status_code, 202)
                for _ in range(100):
                    status = client.get(jobs_url).json()
                    if status.get("stage") == "model_request":
                        break
                    time.sleep(0.01)
                self.assertEqual(status.get("stage"), "model_request", status)
                cancelled = client.post(f"{jobs_url}/cancel")
                self.assertEqual(cancelled.status_code, 200, cancelled.text)
                self.assertEqual(cancelled.json(), {"status": "cancelled", "completed": 0, "total": 1})
                stopped = client.get(jobs_url).json()
                self.assertEqual(stopped['status'], 'cancelled')
                self.assertTrue(stopped['uncertain'])
                self.assertEqual(client.post(jobs_url, json=retry).status_code, 409)
                self.assertEqual(source.read_text(), "<main>Before</main>")

    def test_multi_page_implementation_is_staged_sequentially_before_one_write(self):
        self._check_staged_implementation(large=False)

    def test_large_spa_prompts_are_scoped_but_writes_preserve_other_sections(self):
        self._check_staged_implementation(large=True)

    def test_seven_page_gateway_recovery_keeps_shared_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'site'
            root.mkdir()
            source = root / 'index.html'
            original = '<main>' + ''.join(f'<p>Page {i}</p>' for i in range(7)) + '</main>'
            source.write_text(original)
            image = io.BytesIO()
            Image.new('RGB', (8, 8)).save(image, format='PNG')
            ids, sent = [], []

            async def send(*args):
                pid = module.implementation_page_context.get()
                i = ids.index(pid)
                sent.append(i)
                if i == 3 and sent.count(i) == 1:
                    return module.httpx.Response(524, content=b'')
                text = json.dumps(dict(coverage=dict(page_id=pid, component='p', files=['index.html'],
                    summary=f'Restyle page {i}', consistency='Kept shared rules'),
                    edits=[dict(path='index.html', old=f'<p>Page {i}</p>', new=f'<p class="new{i}">Page {i}</p>')]))
                return module.httpx.Response(200, json={'choices': [{'message': {'content': text}}]})

            with (patch.object(module.settings, 'allowed_project_roots', tmp),
                  patch.object(module.settings, 'data_dir', Path(tmp) / 'data'),
                  patch.object(module, 'channel', return_value=('https://relay.invalid/v1', 'test', 'mock', 'openai')),
                  patch.object(module, 'send_relay', side_effect=send), TestClient(module.app) as client):
                project = client.post('/api/projects', json={'path': str(root), 'writable': False}).json()['id']
                module.store(project, {'analysis': {'design_brief': 'Use consistent spacing.'}})
                for i in range(7):
                    pid = client.post('/api/pages', json=dict(project_id=project, title=f'P{i}', path=f'/view{i}')).json()['id']
                    ids.append(pid)
                    client.patch(f'/api/pages/{project}/{pid}', json={'document': f'# Page {i}'})
                    aid = client.post(f'/api/designs/import/{project}/{pid}', content=image.getvalue()).json()['id']
                    self.assertEqual(client.post(f'/api/artifacts/{project}/{aid}/approve').status_code, 200)
                url = f'/api/implementation/{project}/jobs'

                def submit(options):
                    response = client.post(url, json=options)
                    self.assertEqual(response.status_code, 202, response.text)
                    for _ in range(200):
                        state = client.get(url).json()
                        if state['status'] != 'running':
                            return state
                        time.sleep(.01)
                    self.fail('generation did not settle')

                result = submit({})
                self.assertEqual(result.get('completed'), 0, result)
                self.assertEqual(sent, [0, 1, 2, 3])
                self.assertEqual(result['reason'], 'result_unknown')
                retry = dict(previous_batch=result['batch_id'], confirm_unknown=True)
                source.write_text(original + '\n<!-- changed -->')
                self.assertEqual(submit(retry)['reason'], 'basis_changed')
                self.assertEqual(sent, [0, 1, 2, 3])
                source.write_text(original)
                result = submit(retry)
                self.assertEqual(result['status'], 'ready', result)
                self.assertEqual(sent, [0, 1, 2, 3, 0, 1, 2, 3, 4, 5, 6])
                self.assertEqual(len(result['proposal']['coverage']), 7)
                self.assertEqual(result['proposal']['render_check']['status'], 'passed')
                for i in range(7):
                    self.assertIn(f'class="new{i}"', result['proposal']['diff'])
                self.assertEqual(source.read_text(), original)

    def test_resume_staged_pages_after_gateway_timeout(self):
        with patch.object(module, 'PLAN_GENERATION_CONCURRENCY', 1):
            self._check_staged_implementation(large=False, resume=True)

    def _check_staged_implementation(self, large, resume=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "index.html"
            other = '<section id="other">' + '<p>Other content</p>\n' * 1100 + '</section>' if large else ''
            original = f'<main><section id="one">One</section><section id="two">Two</section>{other}</main>\n'
            source.write_text(original)
            (root / "archived.html").write_text("<main>Archive</main>")
            (root / "shared.css").write_text("main { display: grid; }")
            (root / "components").mkdir()
            for name in ("OnePanel", "TwoPanel", "ArchivedPage"):
                (root / "components" / f"{name}.vue").write_text(f"<template>{name}</template>")
            page_ids = {}
            calls = []
            one_attempts = 0

            async def respond(messages, text_channel, *, images=()):
                nonlocal one_attempts
                payload = json.loads(messages[1]["content"])
                target = payload["target_page"]
                page_id = target["id"]
                sources = payload["current_source_after_previous_page_stages"]
                panel = "OnePanel" if page_id == page_ids["one"] else "TwoPanel"
                self.assertEqual(set(sources), {"index.html", "shared.css", f"components/{panel}.vue"})
                self.assertEqual(payload["available_source_files"], sorted(sources))
                current = sources["index.html"]
                if large:
                    self.assertNotIn('id="other"', current)
                    self.assertEqual('id="one"' in current, page_id == page_ids['one'])
                    self.assertEqual('id="two"' in current, page_id == page_ids['two'])
                calls.append((page_id, current, len(images)))
                if page_id == page_ids["one"]:
                    one_attempts += 1
                    if one_attempts == 1:
                        # This is a real file in the inventory, but not in the first page's request.
                        edit = {"path": "components/TwoPanel.vue", "old": "TwoPanel", "new": "unrelated"}
                        component, summary = "TwoPanel", "Wrong page."
                    else:
                        edit = {"path": "index.html", "old": '<section id="one">One</section>', "new": '<section id="one" class="hero">One</section>'}
                        component, summary = "section#one", "Applied the approved hero hierarchy to the first page section."
                else:
                    # Concurrent read-only drafting starts from the immutable baseline snapshot.
                    if resume:
                        self.assertIn('id="one" class="hero"', current)
                        if len(calls) == 3:
                            raise module.HTTPException(504, '524')
                    else:
                        self.assertNotIn('id="one" class="hero"', current)
                    edit = {"path": "index.html", "old": '<section id="two">Two</section>', "new": '<section id="two" class="feature-grid">Two</section>'}
                    component, summary = "section#two", "Applied the distinct feature layout to the second page section."
                return json.dumps({
                    "coverage": {"page_id": page_id, "component": component, "files": [edit["path"]], "summary": summary, "consistency": "Shared controls retained."},
                    "edits": [edit],
                })

            reply = AsyncMock(side_effect=respond)
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "writable_project_roots", tmp),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module, "chat_with_channel", reply),
                TestClient(module.app) as client,
            ):
                project = client.post("/api/projects", json={"path": tmp, "writable": True}).json()["id"]
                module.store(project, {"analysis": {"design_brief": "Shared rules: clear contrast, consistent navigation, responsive layout."}})
                image = io.BytesIO()
                Image.new("RGB", (8, 8)).save(image, format="PNG")
                archived = client.post("/api/pages", json={"project_id": project, "title": "Archived", "path": "/archived"}).json()
                client.patch(f"/api/pages/{project}/{archived['id']}", json={"selected": False})
                for key, title, path in (("one", "First page", "/#one"), ("two", "Second page", "index.html#/two")):
                    page = client.post("/api/pages", json={"project_id": project, "title": title, "path": path}).json()
                    page_ids[key] = page["id"]
                    client.patch(f"/api/pages/{project}/{page['id']}", json={"document": f"# {title}"})
                    artifact = client.post(f"/api/designs/import/{project}/{page['id']}", content=image.getvalue()).json()
                    self.assertEqual(client.post(f"/api/artifacts/{project}/{artifact['id']}/approve").status_code, 200)

                response = client.post(f"/api/implementation/{project}/jobs")
                self.assertEqual(response.status_code, 202, response.text)
                for _ in range(100):
                    result = client.get(f"/api/implementation/{project}/jobs").json()
                    if result["status"] != "running":
                        break
                    time.sleep(0.01)
                url = f'/api/implementation/{project}/jobs'
                if resume:
                    self.assertEqual(result['reason'], 'result_unknown', result)
                    self.assertEqual(result['completed'], 0)
                    self.assertEqual([p['state'] for p in result['pages']], ['failed', 'unknown'])
                    module.implementation_jobs.clear()
                    module.implementation_progress.clear()
                    def snapshot():
                        return {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in (root / 'data').rglob('*.json')}
                    before = snapshot()
                    recovered = client.get(url).json()
                    self.assertEqual(snapshot(), before)
                    self.assertEqual(recovered['completed'], 0)
                    self.assertNotIn('edits', recovered)
                    self.assertEqual(client.post(url).status_code, 409)
                    retry = dict(previous_batch=recovered['batch_id'], confirm_unknown=True)
                    self.assertEqual(client.post(url, json=retry).status_code, 202)
                    for _ in range(100):
                        result = client.get(url).json()
                        if result['status'] != 'running':
                            break
                        time.sleep(0.01)
                    self.assertEqual([c[0] for c in calls], [page_ids['one']]*2 + [page_ids['two'], page_ids['one'], page_ids['two']])
                    self.assertEqual(client.post(url, json=retry).status_code, 409)
                    self.assertEqual(client.post(url).status_code, 409)
                self.assertEqual(result["status"], "ready", result)
                proposal = result["proposal"]
                self.assertEqual([item["page_id"] for item in proposal["coverage"]], [page_ids["one"], page_ids["two"]])
                expected = [page_ids['one']] * (3 if resume else 2) + [page_ids['two']] * (2 if resume else 1)
                self.assertEqual(sorted(call[0] for call in calls), sorted(expected))
                self.assertEqual([call[2] for call in calls], [1]*len(expected))
                self.assertNotIn("unrelated", proposal["diff"])
                self.assertIn("Shared controls retained.", proposal["coverage"][0]["consistency"])
                self.assertIn('class="hero"', proposal["diff"])
                self.assertIn('class="feature-grid"', proposal["diff"])
                self.assertEqual(source.read_text(), original)
                receipt = client.post(f"/api/implementation/{project}/apply", json={"token": proposal["token"]}).json()
                self.assertEqual(receipt["files"], ["index.html"])
                self.assertEqual(len(receipt["pages"]), 2)
                summary_path, = (root / 'data').rglob('implementation-summary.json')
                self.assertFalse(summary_path.with_name('implementation.json').exists())
                summary = module.json.loads(summary_path.read_text())
                self.assertEqual([p['page_id'] for p in summary['pages']], [p['page_id'] for p in receipt['pages']])
                self.assertEqual(summary['files']['index.html']['after'], module.sha256(source.read_bytes()).hexdigest())
                self.assertNotIn(proposal['token'], summary_path.read_text())
                self.assertNotIn('feature-grid', summary_path.read_text())
                self.assertIn('class="hero"', source.read_text())
                self.assertIn('class="feature-grid"', source.read_text())
                if large:
                    self.assertIn(other, source.read_text())

    def test_multimodal_retries_preserve_conversation_and_attach_reference_image_to_latest_user(self):
        async def exercise():
            messages = [
                {"role": "system", "content": "Implement from the approved reference."},
                {"role": "user", "content": "Initial implementation request."},
                {"role": "assistant", "content": "{}"},
                {"role": "user", "content": "The proposal was invalid; correct page coverage."},
            ]
            for protocol in ("openai", "responses", "anthropic", "gemini"):
                captured = {}

                async def relay(url, headers, payload, actual_protocol):
                    captured.update(url=url, headers=headers, payload=payload, protocol=actual_protocol)
                    if protocol == "responses":
                        return module.httpx.Response(200, json={"output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}]})
                    if protocol == "anthropic":
                        return module.httpx.Response(200, json={"content": [{"type": "text", "text": "ok"}]})
                    if protocol == "gemini":
                        return module.httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "ok"}]}}]})
                    return module.httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

                with patch.object(module, "channel", return_value=("https://relay.example/v1", "key", "model", protocol)), patch.object(module, "relay_chat_with_retries", new_callable=AsyncMock, side_effect=relay):
                    self.assertEqual(await module.chat(messages, images=("aW1hZ2U=",)), "ok")
                payload = captured["payload"]
                if protocol == "gemini":
                    contents = payload["contents"]
                    self.assertEqual([entry["parts"][0]["text"] for entry in contents[:3]], ["Initial implementation request.", "{}", "The proposal was invalid; correct page coverage."])
                    self.assertEqual(contents[-1]["parts"][1]["inlineData"]["data"], "aW1hZ2U=")
                elif protocol == "anthropic":
                    self.assertEqual(len(payload["messages"]), 3)
                    self.assertEqual(payload["messages"][1]["content"], "{}")
                    self.assertEqual(payload["messages"][-1]["content"][0]["text"], "The proposal was invalid; correct page coverage.")
                    self.assertEqual(payload["messages"][-1]["content"][1]["source"]["data"], "aW1hZ2U=")
                elif protocol == "responses":
                    self.assertEqual(len(payload["input"]), 4)
                    self.assertEqual(payload["input"][2]["content"], "{}")
                    self.assertEqual(payload["input"][-1]["content"][0]["text"], "The proposal was invalid; correct page coverage.")
                    self.assertEqual(payload["input"][-1]["content"][1]["image_url"], "data:image/png;base64,aW1hZ2U=")
                else:
                    self.assertEqual(len(payload["messages"]), 4)
                    self.assertEqual(payload["messages"][2]["content"], "{}")
                    self.assertEqual(payload["messages"][-1]["content"][0]["text"], "The proposal was invalid; correct page coverage.")
                    self.assertEqual(payload["messages"][-1]["content"][1]["image_url"]["url"], "data:image/png;base64,aW1hZ2U=")
        module.asyncio.run(exercise())

    def test_relay_channel_routes_text_and_image_through_browser_headers(self):
        public = [(module.socket.AF_INET, module.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        private = [(module.socket.AF_INET, module.socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        self.addCleanup(patch.stopall)
        patch.object(module.socket, "getaddrinfo", lambda host, port, **kwargs: private if "127.0.0.1" in host else public).start()
        headers = {
            "X-Frontloom-Text-Base-Url": "https://chaiai.cc/v1",
            "X-Frontloom-Text-Key": "sk-text-test",
            "X-Frontloom-Text-Model": "relay-text-1",
            "X-Frontloom-Image-Base-Url": "https://pic.chaiai.cc/v1",
            "X-Frontloom-Image-Key": "sk-image-test",
            "X-Frontloom-Image-Model": "relay-image-1",
        }
        image = io.BytesIO()
        Image.new("RGB", (8, 8)).save(image, format="PNG")
        calls = []

        def reply(request):
            calls.append(request)
            if request.method == "GET":
                if request.url.path == "/v1beta/models":
                    return module.httpx.Response(200, json={"models": [{"name": "models/gemini-test"}]})
                if request.headers.get("authorization") == "Bearer gemini-list-test":
                    return module.httpx.Response(404)
                return module.httpx.Response(200, json={"data": [{"id": "relay-text-1"}]})
            if request.url.path.endswith("/responses"):
                return module.httpx.Response(200, json={"output": [{"type": "message", "content": [{"type": "output_text", "text": "# Responses"}]}]})
            if request.url.path.endswith("/messages"):
                return module.httpx.Response(200, json={"content": [{"type": "text", "text": "# Anthropic"}]})
            if request.url.path.endswith((":generateContent", ":streamGenerateContent")):
                if request.url.host == "pic.chaiai.cc":
                    parts = [{"inlineData": {"data": base64.b64encode(image.getvalue()).decode()}}]
                    return module.httpx.Response(200, json={"candidates": [{"content": {"parts": parts}}]})
                return module.httpx.Response(200, headers={"content-type": "text/event-stream"}, text='data: {"candidates":[{"content":{"parts":[{"text":"# Gemini"}]}}]}\n\n')
            if request.url.path.endswith("/chat/completions"):
                payload = json.loads(request.content)
                if payload["model"] == "responses-only":
                    return module.httpx.Response(400, json={"error": {"message": "Use /v1/responses for this model."}})
                if payload["model"] == "invalid-key":
                    return module.httpx.Response(401)
                messages = payload["messages"]
                try:
                    body = json.loads(messages[1]['content'])
                except (IndexError, ValueError):
                    body = {}
                if isinstance(body, dict) and body.keys() & {'structure', 'modules', 'chunks'}:
                    content = inventory_reply(messages, {'summary': 'Inventory', 'pages': []}, ['Demo'])
                else:
                    content = "# Brief"
                return module.httpx.Response(200, json={"choices": [{"message": {"content": content}}]})
            return module.httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(image.getvalue()).decode()}]})

        transport = module.httpx.MockTransport(reply)
        real_client = module.httpx.AsyncClient
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module.settings, "allow_browser_channel", True),
                patch.object(module.httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs)),
            ):
                client = TestClient(module.app)
                self.assertTrue(client.get("/api/config").json()["channel_configurable"])
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                analyzed = client.post("/api/analyze", json={"project_id": project}, headers=headers)
                self.assertEqual(analyzed.status_code, 200, analyzed.text)
                self.assertEqual(calls[-1].headers["authorization"], "Bearer sk-text-test")
                self.assertTrue(any('<main>Demo</main>' in req.content.decode() for req in calls))
                self.assertIsNone(analyzed.json()['image_plan'])
                self.assertEqual(client.post(f'/api/projects/{project}/image-plan/run', json={'plan_id': analyzed.json()['plan_id']}).status_code, 409)
                # Use a standalone manual project fixture for the channel contract below.
                module.store(project, {'analysis': {}, 'pages': []})
                page = client.post("/api/pages", json={"project_id": project, "title": "Home"}).json()["id"]
                confirmed = client.post(f"/api/projects/{project}/inventory-scope", json={"selected_page_ids": [page]})
                self.assertEqual(confirmed.status_code, 200, confirmed.text)
                shared = client.post(f"/api/projects/{project}/design-brief", json={"language": "zh"}, headers=headers)
                self.assertEqual(shared.status_code, 200, shared.text)
                self.assertEqual(client.post(f"/api/pages/{project}/{page}/document", json={}).status_code, 503)
                self.assertEqual(client.post(f"/api/pages/{project}/{page}/document", json={}, headers=headers).status_code, 200)
                self.assertEqual(calls[-1].url, "https://chaiai.cc/v1/chat/completions")
                self.assertEqual(calls[-1].headers["authorization"], "Bearer sk-text-test")
                self.assertEqual(json.loads(calls[-1].content)["model"], "relay-text-1")
                self.assertTrue(json.loads(calls[-1].content)["stream"])
                design = {"project_id": project, "page_id": page, "prompt": "Clean layout"}
                generated = client.post("/api/designs/generate", json=design, headers=headers)
                self.assertEqual(generated.status_code, 200, generated.text)
                self.assertEqual(calls[-1].url, "https://pic.chaiai.cc/v1/images/generations")
                self.assertEqual(calls[-1].headers["authorization"], "Bearer sk-image-test")
                self.assertEqual(json.loads(calls[-1].content)["model"], "relay-image-1")
                revision = client.post("/api/designs/generate", json=design | {"base_artifact_id": generated.json()["id"]}, headers=headers)
                self.assertEqual(revision.status_code, 200, revision.text)
                self.assertEqual(calls[-1].url, "https://pic.chaiai.cc/v1/images/edits")
                self.assertEqual(calls[-1].headers["authorization"], "Bearer sk-image-test")
                for protocol, path, authorization, expected in (
                    ("responses", "/v1/responses", "authorization", "# Responses"),
                    ("anthropic", "/v1/messages", "x-api-key", "# Anthropic"),
                    ("gemini", "/v1beta/models/relay-text-1:streamGenerateContent", "x-goog-api-key", "# Gemini"),
                ):
                    result = client.post(f"/api/pages/{project}/{page}/document", json={}, headers=headers | {
                        "X-Frontloom-Text-Protocol": protocol, "X-Frontloom-Text-Base-Url": "https://chaiai.cc",
                    })
                    self.assertEqual(result.status_code, 200, result.text)
                    self.assertEqual(result.json()["document"], expected)
                    self.assertEqual(calls[-1].url.path, path)
                    self.assertIn("sk-text-test", calls[-1].headers[authorization])
                listing = client.post("/api/models/text", headers=headers)
                self.assertEqual(listing.json(), {"models": ["relay-text-1"]})
                self.assertEqual(calls[-1].url.path, "/v1/models")
                listing = client.post("/api/models/image", headers=headers | {"X-Frontloom-Image-Key": "gemini-list-test"})
                self.assertEqual(listing.json(), {"models": ["gemini-test"]})
                self.assertEqual([call.url.path for call in calls[-2:]], ["/v1/models", "/v1beta/models"])
                self.assertEqual(calls[-1].headers["x-goog-api-key"], "gemini-list-test")
                document_url = f"/api/pages/{project}/{page}/document"
                automatic = client.post(document_url, json={}, headers=headers | {"X-Frontloom-Text-Model": "responses-only"})
                self.assertEqual(automatic.json()["document"], "# Responses")
                self.assertEqual([call.url.path for call in calls[-2:]], ["/v1/chat/completions", "/v1/responses"])
                before = len(calls)
                invalid = client.post(document_url, json={}, headers=headers | {"X-Frontloom-Text-Model": "invalid-key"})
                self.assertEqual(invalid.status_code, 422)
                self.assertEqual(len(calls), before + 1)
                gemini_image = headers | {"X-Frontloom-Image-Protocol": "gemini", "X-Frontloom-Image-Base-Url": "https://pic.chaiai.cc/v1beta"}
                fresh = client.post("/api/designs/generate", json=design, headers=gemini_image)
                self.assertEqual(fresh.status_code, 200, fresh.text)
                self.assertEqual(calls[-1].url.path, "/v1beta/models/relay-image-1:generateContent")
                edited = client.post("/api/designs/generate", json=design | {"base_artifact_id": fresh.json()["id"]}, headers=gemini_image)
                self.assertEqual(edited.status_code, 200, edited.text)
                self.assertEqual(json.loads(calls[-1].content)["contents"][0]["parts"][1]["inlineData"]["mimeType"], "image/png")
                partial = client.post("/api/designs/generate", json=design, headers={"X-Frontloom-Image-Base-Url": "https://pic.chaiai.cc/v1"})
                self.assertEqual(partial.status_code, 422)
                blocked = client.post("/api/pages/{}/{}/document".format(project, page), json={}, headers=headers | {"X-Frontloom-Text-Base-Url": "https://127.0.0.1/v1"})
                self.assertEqual(blocked.status_code, 422)

    def test_inventory_scope_requires_project_page_ids_and_reopens_on_selection_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"):
                client = TestClient(module.app)
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                page_id = client.post("/api/pages", json={"project_id": project, "title": "Home", "path": "/"}).json()["id"]
                module.store(project, {"analysis": {"scope": "full", "inventory_confirmed": False}})
                self.assertEqual(client.post(f"/api/projects/{project}/inventory-scope", json={"selected_page_ids": ["unknown"]}).status_code, 422)
                confirmed = client.post(f"/api/projects/{project}/inventory-scope", json={"selected_page_ids": [page_id]})
                self.assertEqual(confirmed.status_code, 200, confirmed.text)
                self.assertTrue(client.get(f"/api/projects/{project}").json()["analysis"]["inventory_confirmed"])
                changed = client.patch(f"/api/pages/{project}/{page_id}", json={"selected": False})
                self.assertEqual(changed.status_code, 200, changed.text)
                self.assertFalse(client.get(f"/api/projects/{project}").json()["analysis"]["inventory_confirmed"])
                self.assertEqual(client.post(f"/api/projects/{project}/inventory-scope", json={"selected_page_ids": [page_id, page_id]}).status_code, 422)

    def test_relay_endpoint_validation(self):
        public = [(module.socket.AF_INET, module.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        private = [(module.socket.AF_INET, module.socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with patch.object(module.socket, "getaddrinfo", return_value=public):
            self.assertEqual(module.relay_base(" https://relay.example.com/v1/ "), "https://relay.example.com/v1")
            for invalid in ("ftp://relay.example.com/v1", "https://user:pw@relay.example.com/v1", "http://relay.example.com/v1"):
                with self.assertRaises(module.HTTPException, msg=invalid):
                    module.relay_base(invalid)
        with patch.object(module.socket, "getaddrinfo", return_value=private):
            with self.assertRaises(module.HTTPException):
                module.relay_base("https://relay.example.com/v1")
        with self.assertRaises(module.HTTPException):
            module.relay_base("https://relay.invalid/v1")

    def test_unowned_large_sources_are_reduced_to_variables_and_routes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "globals.css").write_text(":root {\n  --brand: #123456;\n}\n" + ".noise { color: red; }\n" * 1000)
            (root / "routes.js").write_text("export const routes = [];\n" + "x" * 12000 + "\nrouter.get('/home', handler);\n")
            (root / "owned.js").write_text("x" * 12000)
            (root / "owned-ref.js").write_text("y" * 12000)
            pages = [{"id": "home", "path": "/", "evidence": ["owned.js：页面入口"],
                      "evidence_refs": [{"path": "owned-ref.js", "sha256": "test"}]}]
            original_read_bytes = Path.read_bytes
            def guarded_read_bytes(path):
                if path.name in {"globals.css", "routes.js"}:
                    raise AssertionError("large unowned sources must not be loaded with read_bytes")
                return original_read_bytes(path)
            with patch.object(Path, "read_bytes", guarded_read_bytes):
                source = module.implementation_sources(root, ["globals.css", "routes.js", "owned.js", "owned-ref.js"], pages)
            self.assertIn(":root {", source["globals.css"])
            self.assertIn("--brand: #123456", source["globals.css"])
            self.assertNotIn(".noise", source["globals.css"])
            self.assertIn("router.get('/home', handler)", source["routes.js"])
            self.assertIn("x" * 12000, source["owned.js"])
            self.assertIn("y" * 12000, source["owned-ref.js"])

    def test_compressed_source_edit_preserves_full_file_and_hash_basis(self):
        full = "before\n:root {\n  --brand: #123456;\n}\n" + "hidden()\n" * 5000 + "after\n"
        excerpt = ":root {\n  --brand: #123456;\n}\n"
        rebased = module.apply_implementation_source_edit(full, "--brand: #123456", "--brand: #abcdef")
        self.assertEqual(rebased, full.replace("--brand: #123456", "--brand: #abcdef"))
        self.assertNotEqual(module.sha256(full.encode()).hexdigest(), module.sha256(excerpt.encode()).hexdigest())

    def test_scratch_image_plan_uses_all_current_selected_pages(self):
        project = {"pages": [{"id": "one", "title": "首页", "selected": True},
                             {"id": "two", "title": "预约页", "selected": True},
                             {"id": "three", "title": "未选页", "selected": False}]}
        plan = module.current_scratch_image_plan(project)
        self.assertEqual([row["page_ids"] for row in plan], [["one"], ["two"]])

    def test_uploaded_source_is_processed_in_memory_only(self):
        with TestClient(module.app) as client:
            before = set(Path(module.settings.data_dir).rglob("*")) if Path(module.settings.data_dir).exists() else set()
            response = client.post("/api/projects/inspect-upload", content=b"<title>Account</title><h1>Profile</h1>router.get('/account', handler);", headers={"X-Frontloom-Filename": "%E9%A1%B5%E9%9D%A2.html", "Content-Type": "application/octet-stream"})
            self.assertEqual(response.status_code, 200, response.text)
            data = response.json()
            self.assertEqual(data["title"], "Account")
            self.assertEqual(data["filename"], "页面.html")
            self.assertIn("Profile", data["suggestion"])
            self.assertEqual(data["route_count"], 1)
            after = set(Path(module.settings.data_dir).rglob("*")) if Path(module.settings.data_dir).exists() else set()
            self.assertEqual(before, after)

    def test_delivery_only_exports_selected_current_latest_designs(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module.settings, 'data_dir', Path(tmp)), TestClient(module.app) as client:
            data = client.post('/api/projects/scratch', json={'title': '首页', 'purpose': '展示推荐商品'}).json()
            pid = data['id']
            url = f'/api/export/{pid}?delivery=true'
            self.assertEqual(client.get(url).status_code, 409)
            project = module.project_record(pid)
            project['analysis']['design_brief'] = '统一方向'
            page = project['pages'][0]
            page.update(document='首页文档')
            project['pages'].extend([dict(page, id='other', selected=False), dict(page, id='pending')])
            item = dict(id='first', page_id=page['id'], approved=True, filename='first.png',
                        reviewed_revision=module.brief_revision(page, '统一方向'), prompt='internal')
            project['artifacts'] = [item, dict(item, id='hidden', page_id='other')]
            module.store(pid, project)
            self.assertEqual(client.get(url).status_code, 409)
            folder = Path(tmp) / 'projects' / pid
            folder.mkdir(parents=True, exist_ok=True)
            (folder / 'first.png').write_bytes(b'design')
            self.assertEqual(client.get(url + '&expected=old').status_code, 409)
            with zipfile.ZipFile(io.BytesIO(client.get(url).content)) as bundle:
                doc = f"docs/{page['id']}.md"
                self.assertEqual(set(bundle.namelist()), {'manifest.json', 'shared-direction.md', doc, 'designs/first.png'})
                self.assertEqual(bundle.read(doc).decode(), '首页文档')
                self.assertEqual(bundle.read('shared-direction.md').decode(), '统一方向')
                self.assertEqual(bundle.read('designs/first.png'), b'design')
                self.assertEqual(json.loads(bundle.read('manifest.json'))['pages'], [dict(id=page['id'], title='首页', version='first', document=doc, design='designs/first.png')])
            module.store(pid, {'artifacts': [item, dict(item, id='new', approved=False)]})
            self.assertEqual(client.get(url).status_code, 409)
            module.store(pid, {'artifacts': [dict(item, reviewed_revision='expired')]})
            self.assertEqual(client.get(url).status_code, 409)

    def test_scratch_project_can_generate_brief_without_readable_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.object(module.settings, "allowed_project_roots", tmp), \
                 patch.object(module.settings, "data_dir", root / "data"), \
                 patch.object(module, "markdown", new_callable=AsyncMock, return_value="# Confirmed requirements"), \
                 TestClient(module.app) as client:
                created = client.post("/api/projects/scratch", json={"title": "预约页面", "purpose": "客户选择服务和时间并提交预约"})
                self.assertEqual(created.status_code, 200, created.text)
                project_id = created.json()["id"]
                self.assertEqual(client.get(f"/api/projects/{project_id}").json()["source"]["indexed_files"], 0)
                with patch.object(module.settings, "allowed_project_roots", str(Path.cwd())):
                    no_source = client.post(f"/api/implementation/{project_id}/jobs")
                self.assertEqual(no_source.status_code, 422, no_source.text)
                self.assertEqual("source_required", no_source.json()["detail"])
                for data in [created.json(), client.get(f'/api/projects/{project_id}').json()]:
                    self.assertFalse(data['source']['readable'])
                    self.assertFalse(data['writable'])
                    self.assertEqual(data['inventory_job']['status'], 'not_applicable')
                denied = client.post('/api/analyze/jobs', json={'project_id': project_id})
                self.assertEqual(denied.json()['detail'], 'source_required')
                page_id = created.json()["pages"][0]["id"]
                drafted = client.post(f"/api/pages/{project_id}/{page_id}/document")
                self.assertEqual(drafted.status_code, 200, drafted.text)
                self.assertEqual(drafted.json()["document"], "# Confirmed requirements")
                context = module.markdown.await_args.args[3]
                self.assertEqual(context["user_confirmed_requirements"], "客户选择服务和时间并提交预约")
                module.store(project_id, {"plan_run": {"status": "done"}})
                added = client.post("/api/pages", json={"project_id": project_id, "title": "确认页", "description": "展示预约结果"})
                self.assertEqual(added.status_code, 200, added.text)
                scratch = module.get_project(project_id)
                self.assertIsNone(scratch["plan_run"])
                new_page_id = added.json()["id"]
                blocked = client.post(f"/api/pages/{project_id}/{new_page_id}/document")
                self.assertEqual(blocked.status_code, 409, blocked.text)
                selected_ids = [page_id, new_page_id]
                confirmed = client.post(f"/api/projects/{project_id}/inventory-scope", json={"selected_page_ids": selected_ids})
                self.assertEqual(confirmed.status_code, 200, confirmed.text)
                self.assertTrue(client.get(f"/api/projects/{project_id}").json()["analysis"]["inventory_confirmed"])
                for selected_id in selected_ids:
                    drafted_page = client.post(f"/api/pages/{project_id}/{selected_id}/document")
                    self.assertEqual(drafted_page.status_code, 200, drafted_page.text)
                design = client.post(f"/api/projects/{project_id}/design-brief", json={})
                self.assertEqual(design.status_code, 200, design.text)
                scratch = module.get_project(project_id)
                self.assertEqual([row["page_ids"] for row in module.current_scratch_image_plan(scratch)],
                                 [[page_id], [new_page_id]])
                selected_ids = [page_id, added.json()["id"]]
                self.assertNotIn('image_plan', scratch['analysis'])
                scope = {'selected_page_ids': selected_ids}
                self.assertEqual(client.post(f'/api/projects/{project_id}/inventory-scope', json=scope).status_code, 200)
                plan_id = client.post(f'/api/projects/{project_id}/image-plan', json=scope).json()['plan_id']
                mismatch = client.post(f"/api/projects/{project_id}/image-plan/run", json={
                    "plan_id": plan_id, "selected_page_ids": [page_id],
                })
                self.assertEqual(mismatch.status_code, 409, mismatch.text)
                self.assertIn("预约页面、确认页", mismatch.json()["detail"])
                captured = []
                async def capture_plan(owner, plan, run, request, payload):
                    captured.append([page_id for row in plan for page_id in row["page_ids"]])
                with patch.object(module, "execute_image_plan", new=capture_plan):
                    submitted = client.post(f"/api/projects/{project_id}/image-plan/run", json={
                        "plan_id": plan_id, "selected_page_ids": selected_ids,
                    })
                    self.assertEqual(submitted.status_code, 202, submitted.text)
                    self.assertEqual(submitted.json()["total"], 2)
                    for _ in range(50):
                        if captured:
                            break
                        time.sleep(0.01)
                self.assertEqual(captured, [selected_ids])
                module.plan_jobs.pop(project_id, None)
                static = Path(module.__file__).parent / "static"
                frontend = (static / "inventory.js").read_text(encoding="utf-8")
                self.assertIn("function imagePlanFor(owner)", frontend)
                self.assertIn("selected_page_ids: plan.flatMap(row => row.page_ids)", (static / "design.js").read_text(encoding="utf-8"))
                scope_request = frontend.index("const result = await api(`/projects/${enc(owner.id)}/inventory-scope`")
                stage_switch = frontend.index("location.hash = 'spec';", scope_request)
                self.assertLess(scope_request, stage_switch)
                self.assertIn("selected_page_ids, language", frontend[scope_request:stage_switch])
                self.assertIn("无法确认页面范围，请重试。", frontend[stage_switch:stage_switch + 600])
                self.assertIn("/page-selection`, {...json('POST'", frontend)
                self.assertIn("AbortController", frontend)
                self.assertIn("批量保存选择超时", frontend)
                self.assertIn("确认范围并启动源码分析", (static / "index.html").read_text(encoding="utf-8"))

    def test_batch_page_selection_updates_all_pages_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Demo</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"):
                client = TestClient(module.app)
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                first = client.post("/api/pages", json={"project_id": project, "title": "Home", "path": "/"}).json()["id"]
                second = client.post("/api/pages", json={"project_id": project, "title": "About", "path": "/about"}).json()["id"]
                cleared = client.post(f"/api/projects/{project}/page-selection", json={"page_ids": [first, second], "selected": False})
                self.assertEqual(cleared.status_code, 200, cleared.text)
                self.assertEqual(cleared.json()["updated"], 2)
                saved = client.post(f"/api/projects/{project}/page-selection", json={"page_ids": [first, second], "selected": True})
                self.assertEqual(saved.status_code, 200, saved.text)
                self.assertEqual(saved.json()["updated"], 2)
                self.assertEqual(set(saved.json()["selected_page_ids"]), {first, second})
                self.assertEqual(client.post(f"/api/projects/{project}/page-selection", json={"page_ids": [first, first], "selected": False}).status_code, 422)
                self.assertEqual(client.post(f"/api/projects/{project}/page-selection", json={"page_ids": [first, "unknown"], "selected": False}).status_code, 422)
                cleared = client.post(f"/api/projects/{project}/page-selection", json={"page_ids": [first, second], "selected": False})
                self.assertEqual(cleared.status_code, 200, cleared.text)
                self.assertEqual(cleared.json()["selected_page_ids"], [])

    def test_implementation_jobs_are_scoped_to_browser_session(self):
        first = module.browser_session.set("session-one")
        try:
            one = module.implementation_job_key("same-project")
        finally:
            module.browser_session.reset(first)
        second = module.browser_session.set("session-two")
        try:
            two = module.implementation_job_key("same-project")
        finally:
            module.browser_session.reset(second)
        self.assertNotEqual(one, two)
        self.assertEqual(one[:2], two[:2])

    def test_real_partial_write_failure_can_be_restored_from_the_known_write_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first, second = root / "first.html", root / "second.html"
            first.write_text("old first")
            second.write_text("old second")
            plan_path = root / "implementation.json"
            plan_path.write_text(json.dumps({
                "basis": module.proposal_basis({"pages": []}, []),
                "token": "apply-token", "designs": [], "coverage": [], "render_check": {"status": "passed"},
                "files": {
                    "first.html": {"before": module.sha256(b"old first").hexdigest(), "after": "written first"},
                    "second.html": {"before": module.sha256(b"old second").hexdigest(), "after": "written second"},
                },
            }))
            project = {"pages": [], "artifacts": [], "writable": True}
            replace = Path.replace
            first_replacements = 0

            def fail_write_and_rollback(source, target):
                nonlocal first_replacements
                target = Path(target)
                if target == second:
                    raise OSError("simulated second file write failure")
                if target == first:
                    first_replacements += 1
                    if first_replacements == 2:
                        raise OSError("simulated rollback failure")
                return replace(source, target)

            session_token = module.browser_session.set("real-restore-test")
            module.implementation_progress.pop(plan_path, None)
            try:
                with patch.object(module, "implementation_project", return_value=(project, root, [])), \
                     patch.object(module, "implementation_plan_file", return_value=plan_path), \
                     patch.object(module.visual_gate, 'require'), \
                     patch.object(Path, "replace", fail_write_and_rollback):
                    with self.assertRaises(module.HTTPException) as failed:
                        module.logged_apply("real-restore-project", module.ApplyImplementationInput(token="apply-token"), None)
                self.assertEqual(failed.exception.status_code, 500)
                progress = module.implementation_progress[plan_path]
                self.assertEqual(progress["status"], "partial_failure")
                self.assertEqual(progress["recovery_hashes"]["first.html"], module.sha256(b"written first").hexdigest())
                with patch.object(module, "implementation_project", return_value=(project, root, [])), \
                     patch.object(module, "implementation_plan_file", return_value=plan_path):
                    restored = module.restore_partial_write("real-restore-project")
                self.assertEqual(restored["status"], "restored")
                self.assertEqual(first.read_text(), "old first")
                self.assertEqual(second.read_text(), "old second")
            finally:
                module.implementation_progress.pop(plan_path, None)
                module.browser_session.reset(session_token)

    def test_restore_button_only_available_for_partial_write_history(self):
        frontend = (Path(module.__file__).parent / "static" / "delivery.js").read_text(encoding="utf-8")
        self.assertIn("$('restoreWriteBack').classList.toggle('hidden', !ws.implementationRecoveryEnabled)", frontend)
        self.assertIn("implementationRecoveryEnabled = outcome === 'partial_failure';", frontend)
        html = (Path(module.__file__).parent / 'static' / 'index.html').read_text()
        self.assertEqual(html.count('id="restoreWriteBack"'), 1)
        self.assertNotIn('restoreWriteBackResult', html)

        with tempfile.TemporaryDirectory() as tmp:
            key = Path(tmp) / "implementation.json"
            session_token = module.browser_session.set("restore-no-history-test")
            try:
                with patch.object(module, "implementation_project", return_value=({"writable": True}, Path(tmp), [])), \
                     patch.object(module, "implementation_plan_file", return_value=key), \
                     patch.object(module, "implementation_progress", {}):
                    with self.assertRaises(module.HTTPException) as raised:
                        module.restore_partial_write("restore-no-history-project")
                self.assertEqual(raised.exception.status_code, 409)
                self.assertIn("没有可恢复", raised.exception.detail)
            finally:
                module.browser_session.reset(session_token)

    def test_partial_write_restore_rechecks_for_edits_before_replacing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "index.html"
            target.write_text("written")
            backup = root / ".write-backup"
            backup.write_text("original")
            session_token = module.browser_session.set("restore-race-test")
            key = module.implementation_plan_file("restore-race-project")
            module.implementation_progress[key] = {"status": "partial_failure", "recovery_backups": {"index.html": str(backup)},
                                                    "recovery_hashes": {"index.html": module.sha256(b"written").hexdigest()}}
            copy = module.shutil.copyfile
            def edit_during_restore(source, destination):
                result = copy(source, destination)
                target.write_text("saved during recovery")
                return result
            try:
                with patch.object(module, "implementation_project", return_value=({}, root, [])), \
                     patch.object(module, "implementation_plan_file", return_value=key), \
                     patch.object(module.shutil, "copyfile", side_effect=edit_during_restore):
                    with self.assertRaises(module.HTTPException) as raised:
                        module.restore_partial_write("restore-race-project")
                self.assertEqual(raised.exception.status_code, 409)
                self.assertEqual(target.read_text(), "saved during recovery")
                self.assertTrue(backup.exists())
            finally:
                module.implementation_progress.pop(key, None)
                module.browser_session.reset(session_token)

    def test_413_script_upload_copy_is_not_the_image_limit(self):
        app_source = Path(module.__file__).parent / "static" / "workspace.js"
        text = app_source.with_name("core.js").read_text(encoding="utf-8")
        self.assertIn("path === '/projects/inspect-upload'", text)
        self.assertIn("'X-Frontloom-Filename': encodeURIComponent(file.name)", app_source.read_text(encoding="utf-8"))
        self.assertIn("脚本文件为空或超过 2 MB", text)
        self.assertIn("请选择不超过 10 MiB、2000 万像素的图片。", text)

    def test_partial_write_restore_uses_only_recorded_sibling_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "index.html"
            target.write_text("new")
            backup = root / ".write-backup"
            backup.write_text("old")
            session_token = module.browser_session.set("restore-test")
            key = module.implementation_plan_file("restore-project")
            module.implementation_progress[key] = {"status": "partial_failure", "recovery_backups": {"index.html": str(backup)},
                                                    "recovery_hashes": {"index.html": module.sha256(b"new").hexdigest()}}
            try:
                with patch.object(module, "implementation_project", return_value=({}, root, [])), \
                     patch.object(module, "implementation_plan_file", return_value=key):
                    result = module.restore_partial_write("restore-project")
                self.assertEqual(result["status"], "restored")
                self.assertEqual(target.read_text(), "old")
                self.assertFalse(backup.exists())
            finally:
                module.implementation_progress.pop(key, None)
                module.browser_session.reset(session_token)

    def test_partial_write_restore_refuses_to_overwrite_user_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "index.html"
            target.write_text("edited after failure")
            backup = root / ".write-backup"
            backup.write_text("original")
            session_token = module.browser_session.set("restore-edited-test")
            key = module.implementation_plan_file("restore-edited-project")
            module.implementation_progress[key] = {"status": "partial_failure", "recovery_backups": {"index.html": str(backup)},
                                                    "recovery_hashes": {"index.html": module.sha256(b"failed snapshot").hexdigest()}}
            try:
                with patch.object(module, "implementation_project", return_value=({}, root, [])), \
                     patch.object(module, "implementation_plan_file", return_value=key):
                    with self.assertRaises(module.HTTPException) as raised:
                        module.restore_partial_write("restore-edited-project")
                self.assertEqual(raised.exception.status_code, 409)
                self.assertEqual(target.read_text(), "edited after failure")
                self.assertTrue(backup.exists())
            finally:
                module.implementation_progress.pop(key, None)
                module.browser_session.reset(session_token)

    def test_inventory_does_not_truncate_large_project_file_lists(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for index in range(5005):
                (root / f"source-{index:05}.js").write_text("export {};\n")
            files, _ = module.inventory(root)
            self.assertEqual(len(files), 5005)
            self.assertEqual(files[-1], "source-05004.js")

    def test_inventory_skips_dependency_and_environment_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "node_modules" / "ignored").mkdir(parents=True)
            (root / "src" / "App.tsx").write_text("export default function App() {}")
            (root / "src" / ".env.local").write_text("TOKEN=not-for-model")
            (root / "node_modules" / "ignored" / "index.js").write_text("ignored")
            files, snippets = module.inventory(root)
            self.assertIn("src/App.tsx", files)
            self.assertNotIn("node_modules/ignored/index.js", files)
            self.assertNotIn("src/.env.local", files)
            self.assertEqual([item["path"] for item in snippets], ["src/App.tsx"])


if __name__ == "__main__":
    unittest.main()
