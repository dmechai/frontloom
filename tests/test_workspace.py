import io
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
