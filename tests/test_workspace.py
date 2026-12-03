import base64
import io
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
                self.assertEqual(result.json()["source"], {"sample": "index.html"})
                self.assertEqual(client.get("/api/directories", params={"path": str(outside)}).status_code, 400)
                self.assertEqual(client.post("/api/projects", json={"path": str(outside)}).status_code, 400)
                (project / "index.html").unlink()
                self.assertEqual(client.get(f"/api/projects/{result.json()['id']}").status_code, 422)
            finally:
                module.settings.allowed_project_roots, module.settings.data_dir = old_roots, old_data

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
                self.assertEqual(client.post("/api/designs/prompt", json=revised_request | {"page_id": "direction"}).status_code, 404)
                edited_response = module.httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(image.getvalue()).decode()}]})
                upstream = AsyncMock()

                async def edit(url, *, headers, data, files):
                    self.assertTrue(url.endswith("/images/edits"))
                    self.assertEqual(files["image"][1].read(), client.get(original["url"]).content)
                    self.assertIn(updated["document"], data["prompt"])
                    self.assertIn(revised_request["prompt"], data["prompt"])
                    return edited_response

                upstream.__aenter__.return_value.post.side_effect = edit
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
