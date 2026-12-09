"""Access to the configured Bluesky QueueServers."""

import ast
import json
import os
import re
import threading
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from bluesky_queueserver_api.zmq import REManagerAPI


@dataclass(frozen=True)
class QueueProfile:
    id: str
    label: str
    control: str
    info: str | None = None
    documents: str | None = None
    document_format: str = "pickle"
    user: str = "Web_GUI"
    user_group: str = "primary"
    public_key: str | None = None
    encoding: str = "json"
    redis_url: str | None = None
    kernel_host: str | None = None
    notepad: bool = False


def load_profiles() -> list[QueueProfile]:
    raw = os.environ.get("BLUESKY_SERVERS")
    if raw:
        definitions = json.loads(raw)
        if not isinstance(definitions, list):
            raise ValueError("BLUESKY_SERVERS must be a JSON array")
        profiles = [QueueProfile(**definition) for definition in definitions]
    elif control := os.environ.get("QSERVER_ZMQ_CONTROL_ADDRESS"):
        redis_host = os.environ.get("REDIS_URL")
        redis_url = redis_host
        if redis_host and "://" not in redis_host:
            redis_url = f"redis://{redis_host}:{os.environ.get('REDIS_PORT') or '6379'}"
        profiles = [QueueProfile(
            id="default", label="Bluesky", control=control,
            info=os.environ.get("QSERVER_ZMQ_INFO_ADDRESS") or None,
            documents=os.environ.get("BLUESKY_ZMQ_DOCUMENT_ADDRESS") or None,
            document_format=os.environ.get("BLUESKY_ZMQ_DOCUMENT_FORMAT") or "pickle",
            user=os.environ.get("BLUESKY_USER") or "Web_GUI",
            user_group=os.environ.get("BLUESKY_USER_GROUP") or "primary",
            public_key=os.environ.get("QSERVER_ZMQ_PUBLIC_KEY") or None,
            redis_url=redis_url, kernel_host=os.environ.get("QSERVER_HOST") or None,
        )]
    else:
        return []
    ids = set()
    for profile in profiles:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", profile.id) or profile.id in ids:
            raise ValueError("Bluesky profile IDs must be unique and URL-safe")
        if not profile.label.strip() or not profile.control.startswith("tcp://"):
            raise ValueError("Each Bluesky profile needs a label and tcp:// control address")
        if profile.document_format not in {"pickle", "json", "msgpack"}:
            raise ValueError("Unknown Bluesky document format")
        if profile.documents is not None and not isinstance(profile.documents, str):
            raise ValueError("The Bluesky document publisher address must be a string")
        ids.add(profile.id)
    return profiles


class QueueConflict(ValueError):
    pass


def _plans_with_defaults(plans):
    result = {}
    for name, plan in plans.items():
        parameters = []
        for parameter in plan.get("parameters", []):
            converted = dict(parameter)
            if "default" in parameter:
                try:
                    converted["default_value"] = ast.literal_eval(parameter["default"])
                except (ValueError, SyntaxError):
                    pass
            parameters.append(converted)
        result[name] = {**plan, "parameters": parameters}
    return result


def _plan_item_for_web(item: dict) -> dict:
    # Stored QueueServer items can represent an empty argument list as a mapping.
    return {**item, "args": []} if item.get("args") == {} else item


class QueueServer:
    def __init__(self, profile: QueueProfile):
        self.profile = profile
        self.lock = threading.RLock()
        self._client = None
        self._catalog = None
        self._queue = None
        self._history = None
        self._open_runs = None

    @property
    def client(self):
        if self._client is None:
            self._client = REManagerAPI(
                zmq_control_addr=self.profile.control,
                zmq_info_addr=self.profile.info,
                zmq_public_key=self.profile.public_key,
                zmq_encoding=self.profile.encoding,
                request_fail_exceptions=False,
            )
        return self._client

    def call(self, method: str, *args, **kwargs) -> dict:
        with self.lock:
            result = getattr(self.client, method)(*args, **kwargs)
            if result.get("success") is False:
                raise QueueConflict(result.get("msg") or "QueueServer rejected the request")
            return result

    def snapshot(self) -> dict:
        with self.lock:
            status = self.call("status", reload=True)
            queue_version = status.get("plan_queue_uid")
            history_version = status.get("plan_history_uid")
            catalog_version = (status.get("plans_allowed_uid"), status.get("devices_allowed_uid"))
            if self._queue is None or self._queue[0] != queue_version or queue_version is None:
                queue = self.call("queue_get", reload=True)
                self._queue = (queue.get("plan_queue_uid", queue_version), queue)
            if self._history is None or self._history[0] != history_version or history_version is None:
                history = self.call("history_get", reload=True)
                self._history = (history.get("plan_history_uid", history_version), history.get("items", []))
            if self._catalog is None or self._catalog[0] != catalog_version or None in catalog_version:
                group = self.profile.user_group
                plans = self.call("plans_allowed", user_group=group, reload=True)
                devices = self.call("devices_allowed", user_group=group, reload=True)
                self._catalog = (catalog_version, _plans_with_defaults(plans.get("plans_allowed", {})),
                                 devices.get("devices_allowed", {}))
            running = self._queue[1].get("running_item")
            run_list_uid = status.get("run_list_uid")
            open_run_uids = None
            if running and run_list_uid and self.profile.documents and not self.profile.notepad:
                if self._open_runs is None or self._open_runs[0] != run_list_uid:
                    try:
                        runs = self.call("re_runs", option="open", reload=True)
                        self._open_runs = (runs.get("run_list_uid", run_list_uid), [run["uid"] for run in runs["run_list"]])
                    except QueueConflict:
                        self._open_runs = (run_list_uid, None)
                open_run_uids = self._open_runs[1]
            return {
                "status": status,
                "queue": [_plan_item_for_web(item) for item in self._queue[1].get("items", [])],
                "running": _plan_item_for_web(running) if running else None,
                "open_run_uids": open_run_uids,
                "history": [_plan_item_for_web(item) for item in self._history[1]],
                "plans": self._catalog[1],
                "devices": self._catalog[2],
            }

    def _skip(self):
        status = self.call("status", reload=True)
        if status.get("manager_state") not in {"paused", "executing_queue"}:
            raise QueueConflict("There is no running plan to skip")
        if status["manager_state"] == "executing_queue":
            self.call("re_pause", option="immediate")
        deadline = time.monotonic() + 8
        stop_requested = False
        while time.monotonic() < deadline:
            status = self.call("status", reload=True)
            if status.get("manager_state") == "paused" and not stop_requested:
                self.call("re_stop")
                stop_requested = True
            elif status.get("manager_state") == "idle":
                if status.get("items_in_queue"):
                    self.call("queue_start")
                return
            time.sleep(0.15)
        raise QueueConflict("The Run Engine has not finished skipping the plan. Check its current state.")

    def command(self, action: str, data: dict) -> dict:
        with self.lock:
            if self.profile.notepad and action in RUN_ACTIONS:
                raise QueueConflict("Run controls are disabled in notepad mode")
            identity = {"user": self.profile.user, "user_group": self.profile.user_group}
            if action in {"add", "execute", "update"}:
                method = {"add": "item_add", "execute": "item_execute", "update": "item_update"}[action]
                options = {"replace": False} if action == "update" else {}
                return self.call(method, data["item"], **identity, **options)
            if action == "add_batch":
                return self.call("item_add_batch", data["items"], **identity)
            if action == "remove":
                return self.call("item_remove_batch", uids=data["uids"], ignore_missing=False)
            if action == "move":
                destination = {"after_uid" if data["after"] else "before_uid": data["destination"]}
                return self.call("item_move_batch", uids=data["uids"], reorder=False, **destination)
            if action == "loop":
                return self.call("queue_mode_set", loop=data["enabled"])
            if action == "pause":
                return self.call("re_pause", option=data.get("option", "immediate"))
            if action == "skip":
                self._skip()
                return {"success": True}
            return self.call(DIRECT_ACTIONS[action])

    def kernel_info(self) -> dict[str, Any]:
        with self.lock:
            info = self.call("config_get").get("config", {}).get("ip_connect_info")
        if not info:
            raise QueueConflict("QueueServer has no active IPython kernel")
        host = self.profile.kernel_host or urlsplit(self.profile.control).hostname
        if info.get("transport", "tcp") != "tcp" or not host:
            raise QueueConflict("The configured IPython kernel requires TCP")
        return {**info, "ip": host}

    def close(self):
        with self.lock:
            if self._client is not None:
                self._client.close()


DIRECT_ACTIONS = {
    "start": "queue_start", "resume": "re_resume", "stop": "re_stop",
    "abort": "re_abort", "halt": "re_halt", "stop_queue": "queue_stop",
    "cancel_stop": "queue_stop_cancel", "clear_queue": "queue_clear", "clear_history": "history_clear",
    "open_environment": "environment_open", "close_environment": "environment_close",
    "destroy_environment": "environment_destroy", "interrupt_kernel": "kernel_interrupt",
}
RUN_ACTIONS = {"execute", "start", "resume", "pause", "stop", "abort", "halt", "skip", "stop_queue", "cancel_stop"}
