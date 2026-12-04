import base64
import io
import time
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

from PIL import Image

from fastapi.testclient import TestClient

from frontloom import app as module


class WorkspaceTests(unittest.TestCase):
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
                self.assertEqual(result.json()["source"], {"indexed_files": 1})
                self.assertEqual(client.get("/api/directories", params={"path": str(outside)}).status_code, 400)
                self.assertEqual(client.post("/api/projects", json={"path": str(outside)}).status_code, 400)
                (project / "index.html").unlink()
                self.assertEqual(client.get(f"/api/projects/{result.json()['id']}").status_code, 422)
            finally:
                module.settings.allowed_project_roots, module.settings.data_dir = old_roots, old_data

    def test_project_load_clears_retired_sample_page_and_stale_analysis(self):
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
                self.assertEqual(data["analysis"], {})

    def test_project_load_retires_legacy_shared_direction_data(self):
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
                project = module.project_record(project_id)
                self.assertNotIn("direction_prompt", project)
                self.assertEqual([artifact["id"] for artifact in project["artifacts"]], ["page-art"])
                self.assertFalse(old_image.exists())
                self.assertEqual([artifact["id"] for artifact in module.load_projects()[project_id]["artifacts"]], ["page-art"])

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
                module.httpx.Response(524),
                ok,
            ]) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                result = await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertIs(result, ok)
                self.assertEqual(relay.await_count, 3)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=[module.httpx.ConnectError("refused"), ok]) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                result = await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertIs(result, ok)
                self.assertEqual(relay.await_count, 2)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=[module.httpx.ReadTimeout("read timed out"), ok]) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                result = await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertIs(result, ok)
                self.assertEqual(relay.await_count, 2)
            with patch.object(module, "relay_request", new_callable=AsyncMock, side_effect=module.HTTPException(504, "timeout")) as relay, patch.object(module.asyncio, "sleep", new_callable=AsyncMock):
                with self.assertRaises(module.HTTPException) as error:
                    await module.relay_chat_with_retries("https://relay.test/v1/chat/completions", {}, {}, "openai")
                self.assertEqual(error.exception.status_code, 504)
                self.assertIn("3 次", error.exception.detail)
                self.assertEqual(relay.await_count, 3)
        module.asyncio.run(exercise())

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
                self.assertEqual(result, {"status": "failed", "detail": "中继连续超时"})

    def test_analysis_wraps_unexpected_failure_without_leaking_exception_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", new_callable=AsyncMock, side_effect=RuntimeError("private trace")), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post("/api/analyze", json={"project_id": project})
                self.assertEqual(response.status_code, 502)
                self.assertIn("RuntimeError", response.json()["detail"])
                self.assertNotIn("private trace", response.json()["detail"])

    def test_implementation_error_advice(self):
        cases = [
            ("Source changed since proposal", "重新打开项目"),
            ("Project is outside WRITABLE_PROJECT_ROOTS or read-only.", "勾选写入权限"),
            ("The upstream relay timed out.", "endpoint"),
            ("The proposal or confirmed designs changed.", "重新确认设计"),
            ("app.js: SyntaxError", "语法错误"),
            ("The model returned edits that could not be matched to the source.", "精确代码编辑"),
        ]
        for detail, expected in cases:
            with self.subTest(detail=detail):
                self.assertIn(expected, module.implementation_error_advice(detail))
        self.assertIn("中继", module.implementation_error_advice("上游中继中断了模型生成：capacity exhausted"))
        self.assertIn("换用", module.implementation_error_advice("模型中继等待上游响应超时（HTTP 524）"))

    def test_full_analysis_keeps_inventory_but_selects_only_recommended_design_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main>Home</main>")
            inventory = {"summary": "Storefront", "recommended_design_count": 2, "design_recommendation": "Cover the main shop and checkout.", "pages": [
                {"title": f"Screen {i}", "path": f"/screen-{i}", "recommended": i < 2, "features": ["Keep for analysis"]}
                for i in range(6)
            ]}
            with patch.object(module.settings, "allowed_project_roots", tmp), patch.object(module.settings, "data_dir", root / "data"), patch.object(module, "chat", new_callable=AsyncMock, return_value=json.dumps(inventory)), TestClient(module.app) as client:
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                response = client.post("/api/analyze", json={"project_id": project, "scope": "full"})
                self.assertEqual(response.status_code, 200, response.text)
                saved = client.get(f"/api/projects/{project}").json()
                self.assertEqual(len(saved["pages"]), 6)
                self.assertEqual(sum(page["selected"] for page in saved["pages"]), 2)
                self.assertEqual(saved["analysis"]["recommended_design_count"], 2)
                self.assertEqual(saved["pages"][5]["features"], ["Keep for analysis"])

    def test_single_page_analysis_focus_and_full_scope_prompt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<main><h1>Account</h1><h2>Overview</h2></main><dialog><h2>Settings</h2></dialog>")
            mock_chat = AsyncMock(return_value=json.dumps({
                "summary": "Account workflow", "product_brief": "A customer portal.",
                "pages": [{"title": "Account", "path": "/index.html", "focus": True}],
                "journeys": [], "design_system": {"colors": "green"},
            }))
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
                prompt = mock_chat.await_args.args[0][1]["content"]
                self.assertIn("focused redesign", prompt)
                self.assertIn("account settings", prompt)
                saved = client.get(f"/api/projects/{project_id}").json()
                self.assertTrue(saved["pages"][0]["selected"])
                self.assertEqual(saved["analysis"]["scope"], "single")
                self.assertEqual(saved["analysis"]["target_page"], "account settings")
                saved["pages"][0]["document"] = "Account profile details."
                saved["pages"].append({"id": "other", "title": "Home", "path": "/home", "document": "Overview."})
                saved["artifacts"] = [{"id": "approved-home", "page_id": "other", "approved": True, "prompt": "Use blue accents and compact cards."}]
                prompt = module.design_prompt(saved, saved["pages"][0]["id"], "")
                self.assertIn("A customer portal.", prompt)
                self.assertIn("green", prompt)
                self.assertIn("Home", prompt)
                self.assertIn("Use blue accents", prompt)
                mock_chat.return_value = json.dumps({"pages": [{"title": "Settings dialog", "path": "/"}]})
                full = client.post("/api/analyze", json={"project_id": project_id, "scope": "full"})
                self.assertEqual(full.status_code, 200, full.text)
                self.assertIn("Plan a full frontend redesign", mock_chat.await_args.args[0][1]["content"])
                self.assertEqual(full.json()["pages"][0]["features"], ["Overview"])
                self.assertEqual(full.json()["pages"][1]["title"], "Settings dialog")
                self.assertTrue(client.get(f"/api/projects/{project_id}").json()["pages"][0]["selected"])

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
                page = client.post("/api/pages", json={"project_id": project, "title": "首页"}).json()["id"]
                design = {"project_id": project, "page_id": page, "prompt": "Readable contrast"}
                self.assertEqual(client.post("/api/designs/prompt", json=design).status_code, 422)
                brief = client.post(f"/api/pages/{project}/{page}/document", json={"language": "zh"})
                self.assertEqual(brief.status_code, 200)
                self.assertIn("Simplified Chinese", mock_chat.await_args.args[0][0]["content"])
                prompt = client.post("/api/designs/prompt", json=design).json()["prompt"]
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
                self.assertIn("Maintain one cohesive visual system", prompt)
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
                with patch.object(module.settings, "model_api_key", "test-only"), patch.object(module.httpx, "AsyncClient", return_value=upstream):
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

    def test_approved_design_proposal_writes_only_after_review_and_rejects_stale_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            queue = root / "deploy"
            queue.mkdir()
            source = root / "index.html"
            (root / "style.css").write_text(".hero { color: red; }")
            original = '<link rel="stylesheet" href="style.css"><main>Demo</main>\n'
            source.write_text(original)
            reply = AsyncMock(side_effect=[
                json.dumps({"edits": [{"path": "missing.css", "old": "stale", "new": "wrong"}]}),
                json.dumps({"edits": [
                    {"path": "index.html", "old": '<main>Demo</main>', "new": '<main class="hero">Demo</main>'},
                ]}),
            ])
            with (
                patch.object(module.settings, "allowed_project_roots", tmp),
                patch.object(module.settings, "writable_project_roots", tmp),
                patch.object(module.settings, "deployment_projects", f"{tmp}=fixture"),
                patch.object(module.settings, "deployment_queue", queue),
                patch.object(module.settings, "data_dir", root / "data"),
                patch.object(module, "chat", reply),
                TestClient(module.app) as client,
            ):
                project = client.post("/api/projects", json={"path": tmp}).json()["id"]
                plan_url = f"/api/implementation/{project}/plan"
                apply_url = f"/api/implementation/{project}/apply"
                self.assertEqual(client.post(plan_url).status_code, 403)
                self.assertEqual(client.post("/api/projects", json={"path": tmp, "writable": True}).status_code, 200)
                page = client.post("/api/pages", json={"project_id": project, "title": "Home"}).json()["id"]
                client.patch(f"/api/pages/{project}/{page}", json={"document": "# Homepage"})
                notes_response = client.patch(f"/api/pages/{project}/{page}", json={"design_notes": "Use a compact header"})
                self.assertEqual(notes_response.json()["design_notes"], "Use a compact header")
                image = io.BytesIO()
                Image.new("RGB", (8, 8)).save(image, format="PNG")
                artifact = client.post(f"/api/designs/import/{project}/{page}", content=image.getvalue()).json()
                self.assertEqual(client.post(plan_url).status_code, 409)
                self.assertEqual(client.post(f"/api/artifacts/{project}/{artifact['id']}/approve").status_code, 200)
                jobs_url = f"/api/implementation/{project}/jobs"
                response = client.post(jobs_url)
                self.assertEqual(response.status_code, 202, response.text)
                for _ in range(100):
                    result = client.get(jobs_url).json()
                    if result["status"] != "running":
                        break
                    time.sleep(0.01)
                self.assertEqual(result["status"], "ready", result)
                proposal = result["proposal"]
                self.assertEqual(reply.await_count, 2)
                implementation_instructions = reply.await_args_list[0].args[0][0]["content"]
                self.assertIn("analyze the entire set together", implementation_instructions)
                self.assertIn("existing source code as authoritative", implementation_instructions)
                self.assertIn("上次生成的改动未通过检查", reply.await_args.args[0][-1]["content"])
                self.assertTrue(reply.await_args.kwargs["images"])
                self.assertIn('<main class="hero">Demo</main>', proposal["diff"])
                self.assertEqual(source.read_text(), original)
                source.write_text("Changed externally")
                self.assertEqual(client.post(apply_url, json={"token": proposal["token"]}).status_code, 409)
                self.assertEqual(source.read_text(), "Changed externally")
                source.write_text(original)
                deployment_url = f"/api/implementation/{project}/deploy"
                self.assertEqual(client.post(deployment_url, json={"token": "unverified"}).status_code, 403)
                receipt = client.post(apply_url, json={"token": proposal["token"]}).json()
                self.assertEqual(receipt["files"], ["index.html"])
                deployment = client.post(deployment_url, json={"token": receipt["deployment_token"]})
                self.assertEqual(deployment.status_code, 202)
                job = deployment.json()["job"]
                self.assertEqual((queue / "pending").read_text(), f"{job} fixture\n")
                self.assertEqual(client.get(f"/api/deployments/{job}").json(), {"status": "queued"})
                self.assertEqual(source.read_text(), '<link rel="stylesheet" href="style.css"><main class="hero">Demo</main>\n')
                self.assertEqual(client.post(apply_url, json={"token": proposal["token"]}).status_code, 409)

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
                if "frontend product analyst" in messages[0]["content"]:
                    content = '{"summary":"Inventory","pages":[],"journeys":[]}'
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
                self.assertIn("<main>Demo</main>", json.loads(calls[-1].content)["messages"][1]["content"])
                page = client.post("/api/pages", json={"project_id": project, "title": "Home"}).json()["id"]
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
