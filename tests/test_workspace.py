import tempfile
import unittest
from pathlib import Path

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
            outside.mkdir()
            old_roots, old_data = module.settings.allowed_project_roots, module.settings.data_dir
            module.settings.allowed_project_roots = str(root)
            module.settings.data_dir = Path(tmp) / "data"
            try:
                client = TestClient(module.app)
                self.assertEqual(client.post("/api/projects", json={"path": str(project)}).status_code, 200)
                self.assertEqual(client.post("/api/projects", json={"path": str(outside)}).status_code, 400)
            finally:
                module.settings.allowed_project_roots, module.settings.data_dir = old_roots, old_data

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
