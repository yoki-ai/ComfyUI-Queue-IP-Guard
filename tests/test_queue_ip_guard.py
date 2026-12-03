import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import AioHTTPTestCase

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MOD_NAME = "comfyui_queue_ip_guard_testmod"


def _load_plugin():
    if MOD_NAME in sys.modules:
        return sys.modules[MOD_NAME]
    spec = importlib.util.spec_from_file_location(
        MOD_NAME,
        os.path.join(PLUGIN_DIR, "__init__.py"),
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules[MOD_NAME] = mod
    # Isolate plugin tests from ComfyUI startup and GPU/model imports.
    server_stub = types.ModuleType("server")
    server_stub.PromptServer = types.SimpleNamespace(instance=None)
    with patch.dict(sys.modules, {"server": server_stub}):
        spec.loader.exec_module(mod)
    return mod


guard_mod = _load_plugin()


class TestQueueIPGuard(AioHTTPTestCase):
    async def get_application(self):
        server_stub = types.ModuleType("server")
        server_stub.PromptServer = types.SimpleNamespace(instance=None)
        server_patch = patch.dict(sys.modules, {"server": server_stub})
        server_patch.start()
        self.addCleanup(server_patch.stop)
        self._tmpdir = tempfile.TemporaryDirectory()
        self.config_path = os.path.join(self._tmpdir.name, "config.json")
        self.log_path = os.path.join(self._tmpdir.name, "blocked.log")
        self._orig_config_path = guard_mod.CONFIG_PATH
        self._orig_log_path = guard_mod.LOG_PATH
        guard_mod.CONFIG_PATH = self.config_path
        guard_mod.LOG_PATH = self.log_path

        self._write_cfg(
            {
                "allowed_ips": ["127.0.0.1", "192.168.20.126"],
                "block_interrupt": True,
                "block_queue_delete": True,
                "deny_message": "您没有取消任务的权限",
            }
        )

        async def _ok_prompt(_req):
            return web.json_response({"prompt_id": "ok-123"})

        async def _ok_interrupt(_req):
            return web.json_response({"ok": True})

        async def _ok_queue(_req):
            return web.json_response({"ok": True})

        app = web.Application(middlewares=[guard_mod.queue_ip_guard])
        guard_mod.register_routes(app)
        app.router.add_post("/prompt", _ok_prompt)
        app.router.add_post("/api/prompt", _ok_prompt)
        app.router.add_post("/interrupt", _ok_interrupt)
        app.router.add_post("/api/interrupt", _ok_interrupt)
        app.router.add_post("/queue", _ok_queue)
        app.router.add_post("/api/queue", _ok_queue)
        return app

    async def tearDownAsync(self):
        await super().tearDownAsync()
        guard_mod.CONFIG_PATH = self._orig_config_path
        guard_mod.LOG_PATH = self._orig_log_path
        self._tmpdir.cleanup()

    def _write_cfg(self, data):
        with open(self.config_path, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)

    async def test_status_reports_whitelist_without_leaking_ips(self):
        resp_allowed = await self.client.get(
            "/api/queue_ip_guard/status",
            headers={"X-Forwarded-For": "192.168.20.126"},
        )
        self.assertEqual(resp_allowed.status, 200)
        body_allowed = await resp_allowed.json()
        self.assertEqual(body_allowed, {"is_allowed": True, "block_prompt_submit": False})
        self.assertNotIn("allowed_ips", body_allowed)

        resp_denied = await self.client.get(
            "/api/queue_ip_guard/status",
            headers={"X-Forwarded-For": "192.168.20.99"},
        )
        self.assertEqual(resp_denied.status, 200)
        body_denied = await resp_denied.json()
        self.assertEqual(body_denied, {"is_allowed": False, "block_prompt_submit": False})

    async def test_prompt_submit_allowed_when_lock_off(self):
        for route in ("/prompt", "/api/prompt"):
            resp = await self.client.post(
                route,
                headers={"X-Forwarded-For": "192.168.20.99"},
                json={"prompt": {}},
            )
            self.assertEqual(resp.status, 200)

    async def test_only_whitelist_can_toggle_prompt_lock_and_persists_config(self):
        # Non-whitelisted IP gets 403 and config is unchanged
        resp_forbidden = await self.client.post(
            "/api/queue_ip_guard/prompt_lock",
            headers={"X-Forwarded-For": "192.168.20.99"},
            json={"enabled": True},
        )
        self.assertEqual(resp_forbidden.status, 403)
        self.assertFalse(guard_mod._load_config()["block_prompt_submit"])

        # Whitelisted IP with invalid body gets 400
        resp_bad = await self.client.post(
            "/api/queue_ip_guard/prompt_lock",
            headers={"X-Forwarded-For": "192.168.20.126"},
            json={"enabled": "yes"},
        )
        self.assertEqual(resp_bad.status, 400)

        # Whitelisted IP enables lock
        with patch.object(guard_mod, "_broadcast_state") as mock_broadcast:
            resp_on = await self.client.post(
                "/api/queue_ip_guard/prompt_lock",
                headers={"X-Forwarded-For": "192.168.20.126"},
                json={"enabled": True},
            )
            self.assertEqual(resp_on.status, 200)
            self.assertEqual(await resp_on.json(), {"ok": True, "block_prompt_submit": True})
            mock_broadcast.assert_called_once_with(True)

        # Verify persisted to config.json while preserving existing keys
        with open(self.config_path, "r", encoding="utf-8") as handle:
            saved = json.load(handle)
        self.assertTrue(saved["block_prompt_submit"])
        self.assertEqual(saved["allowed_ips"], ["127.0.0.1", "192.168.20.126"])
        self.assertEqual(saved["deny_message"], "您没有取消任务的权限")

        # Now non-whitelisted users are blocked from /prompt and /api/prompt
        for route in ("/prompt", "/api/prompt"):
            resp_blocked = await self.client.post(
                route,
                headers={"X-Forwarded-For": "192.168.20.99"},
                json={"prompt": {}},
            )
            self.assertEqual(resp_blocked.status, 403)
            payload = await resp_blocked.json()
            self.assertEqual(payload["code"], "queue_ip_guard")
            self.assertEqual(payload["error"], "当前无法提交新的任务")
            self.assertEqual(payload["node_errors"], {})

        # Whitelisted user can still submit prompts
        resp_white = await self.client.post(
            "/api/prompt",
            headers={"X-Forwarded-For": "192.168.20.126"},
            json={"prompt": {}},
        )
        self.assertEqual(resp_white.status, 200)

        # Verify blocked.log recorded prompt_submit
        with open(self.log_path, "r", encoding="utf-8") as handle:
            log_text = handle.read()
        self.assertIn("action=prompt_submit", log_text)
        self.assertIn("ip=192.168.20.99", log_text)

        # Whitelisted IP disables lock -> non-whitelisted can submit again
        resp_off = await self.client.post(
            "/api/queue_ip_guard/prompt_lock",
            headers={"X-Forwarded-For": "192.168.20.126"},
            json={"enabled": False},
        )
        self.assertEqual(resp_off.status, 200)
        resp_ok = await self.client.post(
            "/api/prompt",
            headers={"X-Forwarded-For": "192.168.20.99"},
            json={"prompt": {}},
        )
        self.assertEqual(resp_ok.status, 200)

    async def test_existing_interrupt_and_queue_delete_guard_still_works(self):
        resp_int = await self.client.post(
            "/api/interrupt",
            headers={"X-Forwarded-For": "192.168.20.99"},
        )
        self.assertEqual(resp_int.status, 403)

        resp_clear = await self.client.post(
            "/api/queue",
            headers={"X-Forwarded-For": "192.168.20.99"},
            json={"clear": True},
        )
        self.assertEqual(resp_clear.status, 403)

        resp_white = await self.client.post(
            "/api/interrupt",
            headers={"X-Forwarded-For": "192.168.20.126"},
        )
        self.assertEqual(resp_white.status, 200)


if __name__ == "__main__":
    unittest.main()
