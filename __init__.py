import json
import logging
import os
import threading
from datetime import datetime

from aiohttp import web

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
WEB_DIRECTORY = "./js"

_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(_DIR, "config.json")
LOG_PATH = os.path.join(_DIR, "blocked.log")
_log = logging.getLogger("ComfyUI-Queue-IP-Guard")
_log_lock = threading.Lock()

_DEFAULT_CONFIG = {
    "allowed_ips": ["127.0.0.1", "::1"],
    "block_interrupt": True,
    "block_queue_delete": True,
    "deny_message": "您不能取消任务",
}
_DENY_CODE = "queue_ip_guard"


def _load_config():
    """Read config.json on every check so whitelist edits apply without a restart."""
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        _log.warning("Failed to read %s (%s); using default policy.", CONFIG_PATH, exc)
        return _fallback_config()

    if not isinstance(data, dict):
        _log.warning("config.json must be a JSON object; using default policy.")
        return _fallback_config()

    allowed = data.get("allowed_ips", _DEFAULT_CONFIG["allowed_ips"])
    if isinstance(allowed, list):
        allowed_ips = [item.strip() for item in allowed if isinstance(item, str) and item.strip()]
    else:
        _log.warning("allowed_ips must be an array of strings; using the default list.")
        allowed_ips = list(_DEFAULT_CONFIG["allowed_ips"])

    def flag(name):
        value = data.get(name, _DEFAULT_CONFIG[name])
        if isinstance(value, bool):
            return value
        _log.warning("%s must be a boolean; using default %s.", name, _DEFAULT_CONFIG[name])
        return _DEFAULT_CONFIG[name]

    return {
        "allowed_ips": allowed_ips,
        "block_interrupt": flag("block_interrupt"),
        "block_queue_delete": flag("block_queue_delete"),
        "deny_message": _deny_message(data),
    }


def _fallback_config():
    return {
        "allowed_ips": list(_DEFAULT_CONFIG["allowed_ips"]),
        "block_interrupt": _DEFAULT_CONFIG["block_interrupt"],
        "block_queue_delete": _DEFAULT_CONFIG["block_queue_delete"],
        "deny_message": _DEFAULT_CONFIG["deny_message"],
    }


def _deny_message(data):
    if "deny_message" not in data:
        return _DEFAULT_CONFIG["deny_message"]
    value = data.get("deny_message")
    if isinstance(value, str) and value.strip():
        return value.strip()
    _log.warning("deny_message must be a non-empty string; using the default message.")
    return _DEFAULT_CONFIG["deny_message"]


def _client_ip(request: web.Request) -> str:
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded:
        first = forwarded.split(",")[0].strip()
        if first:
            return first
    remote = request.remote
    if isinstance(remote, str):
        return remote.strip()
    return ""


# Frontends that call fetchApi("/interrupt") and fetchApi("/queue") send these
# /api-prefixed aliases. They use the same rules as the unprefixed routes.
_LEGACY_API_PREFIX_ALIASES = {
    "/api/interrupt": "/interrupt",
    "/api/queue": "/queue",
}


def _guard_path(path):
    path = path.rstrip("/") or "/"
    return _LEGACY_API_PREFIX_ALIASES.get(path, path)


def _job_id_from_cancel_path(path):
    prefix = "/api/jobs/"
    suffix = "/cancel"
    if not path.startswith(prefix) or not path.endswith(suffix):
        return None
    job_id = path[len(prefix):-len(suffix)]
    if not job_id or "/" in job_id:
        return None
    return job_id


def _queue_snapshot():
    from server import PromptServer

    return PromptServer.instance.prompt_queue.get_current_queue_volatile()


def _job_action(job_id, running, queued):
    for item in running:
        if item[1] == job_id:
            return "interrupt"
    for item in queued:
        if item[1] == job_id:
            return "delete"
    return None


def _action_blocked(action, config):
    if action == "interrupt":
        return config["block_interrupt"]
    if action == "delete":
        return config["block_queue_delete"]
    return False


def _single_job_blocked(job_id, config):
    if not config["block_interrupt"] and not config["block_queue_delete"]:
        return False
    try:
        running, queued = _queue_snapshot()
    except Exception as exc:
        _log.warning("Could not read the queue (%s); blocking cancel.", exc)
        return True
    return _action_blocked(_job_action(job_id, running, queued), config)


async def _read_json_object(request: web.Request):
    raw = await request.read()
    if not raw:
        return None
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    return payload


async def _queue_body_modifies(request: web.Request) -> bool:
    payload = await _read_json_object(request)
    if payload is None:
        return False
    return "clear" in payload or "delete" in payload


async def _batch_cancel_blocked(request: web.Request, config) -> bool:
    if not config["block_interrupt"] and not config["block_queue_delete"]:
        return False
    payload = await _read_json_object(request)
    job_ids = payload.get("job_ids") if payload is not None else None
    if not isinstance(job_ids, list):
        return False
    try:
        running, queued = _queue_snapshot()
    except Exception as exc:
        _log.warning("Could not read the queue (%s); blocking cancel.", exc)
        return True
    for job_id in job_ids:
        if _action_blocked(_job_action(job_id, running, queued), config):
            return True
    return False


def _log_field(value) -> str:
    text = "" if value is None else str(value)
    text = text.replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()
    return text or "-"


def _write_block_log(request: web.Request, ip: str, action: str):
    moment = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")
    line = " ".join([
        moment,
        "拦截成功",
        "ip=" + _log_field(ip),
        "remote=" + _log_field(request.remote),
        "x_forwarded_for=" + _log_field(request.headers.get("X-Forwarded-For")),
        "method=" + _log_field(request.method),
        "path=" + _log_field(request.path),
        "action=" + _log_field(action),
    ])
    try:
        with _log_lock:
            with open(LOG_PATH, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
    except OSError as exc:
        _log.warning("Failed to write %s (%s).", LOG_PATH, exc)


def _deny(request: web.Request, ip: str, action: str, message: str) -> web.Response:
    _write_block_log(request, ip, action)
    _log.warning(
        "Blocked %s %s from %s",
        request.method,
        request.path,
        ip or "unknown",
    )
    body = {"error": message, "code": _DENY_CODE}
    return web.json_response(body, status=403, dumps=lambda data: json.dumps(data, ensure_ascii=False))


@web.middleware
async def queue_ip_guard(request: web.Request, handler):
    if request.method != "POST":
        return await handler(request)

    path = _guard_path(request.path)
    job_id = _job_id_from_cancel_path(path)
    if path not in ("/interrupt", "/queue", "/api/jobs/cancel") and job_id is None:
        return await handler(request)

    config = _load_config()
    ip = _client_ip(request)
    if ip in config["allowed_ips"]:
        return await handler(request)

    if path == "/interrupt":
        if config["block_interrupt"]:
            return _deny(request, ip, "interrupt", config["deny_message"])
        return await handler(request)

    if path == "/queue":
        if config["block_queue_delete"] and await _queue_body_modifies(request):
            return _deny(request, ip, "queue_delete", config["deny_message"])
        return await handler(request)

    if job_id is not None:
        if _single_job_blocked(job_id, config):
            return _deny(request, ip, "job_cancel", config["deny_message"])
        return await handler(request)

    if await _batch_cancel_blocked(request, config):
        return _deny(request, ip, "jobs_cancel", config["deny_message"])
    return await handler(request)


def _install():
    from server import PromptServer

    instance = getattr(PromptServer, "instance", None)
    app = getattr(instance, "app", None) if instance is not None else None
    if app is None:
        _log.warning("PromptServer.instance.app is not ready; queue IP guard was not installed.")
        return

    if queue_ip_guard in app.middlewares:
        return

    app.middlewares.append(queue_ip_guard)
    _log.info("Queue IP guard mounted. Edit %s to change the whitelist without restarting.", CONFIG_PATH)


try:
    _install()
except Exception as exc:
    _log.warning("Queue IP guard failed to load: %s", exc)
