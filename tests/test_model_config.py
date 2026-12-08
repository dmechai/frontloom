import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from frontloom import app as module


class ModelConfigTests(unittest.TestCase):
    def test_server_model_config_is_persisted_private_and_never_returns_key(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module, "settings", module.Settings(_env_file=None, data_dir=Path(tmp))), patch.object(module, "relay_base", side_effect=lambda value: value):
            client = TestClient(module.app)
            payload = {
                "model_base_url": "https://models.example/v1",
                "model_api_key": "test-secret-key",
                "model_name": "text-model",
                "image_model": "image-model",
            }
            saved = client.put("/api/model-config", json=payload)
            self.assertEqual(saved.status_code, 200, saved.text)
            path = Path(tmp) / "model_config.json"
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(path.read_text())["model_api_key"], "test-secret-key")
            read = client.get("/api/model-config")
            self.assertEqual(read.status_code, 200)
            self.assertTrue(read.json()["configured"])
            self.assertNotIn("model_api_key", read.json())
            self.assertEqual(module.channel(None, "text"), ("https://models.example/v1", "test-secret-key", "text-model", "openai"))

    def test_nonempty_environment_settings_override_saved_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "model_config.json").write_text(json.dumps({
                "model_base_url": "https://saved.example/v1",
                "model_api_key": "saved-key",
                "model_name": "saved-text",
                "image_model": "saved-image",
            }))
            runtime_settings = module.Settings(_env_file=None, data_dir=root, model_api_key="env-key", model_name="env-text")
            with patch.object(module, "settings", runtime_settings):
                effective = module.effective_model_config()
            self.assertEqual(effective["model_api_key"], "env-key")
            self.assertEqual(effective["model_name"], "env-text")
            self.assertEqual(effective["model_base_url"], "https://saved.example/v1")
            self.assertEqual(effective["image_model"], "saved-image")

    def test_missing_model_key_does_not_block_config_status_or_workbench(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module, "settings", module.Settings(_env_file=None, data_dir=Path(tmp))):
            client = TestClient(module.app)
            self.assertFalse(client.get("/api/model-config").json()["configured"])
            self.assertEqual(client.get("/").status_code, 200)
