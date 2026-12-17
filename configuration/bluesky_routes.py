"""FastAPI routes for the built-in Bluesky page."""

import csv
import logging
import os
from functools import wraps
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, WebSocket
from fastapi.responses import Response
from pydantic import BaseModel, Field
from redis.exceptions import RedisError

from configuration.bluesky_console import kernel_console
from configuration.bluesky_data import ExperimentData, export_batch, parse_batch
from configuration.bluesky_queue import DIRECT_ACTIONS, QueueConflict, QueueServer, load_profiles
from configuration.bluesky_stream import LiveDocuments, browser_value

LOGGER = logging.getLogger(__name__)


class Plan(BaseModel):
    name: str = Field(min_length=1)
    item_type: Literal["plan", "instruction"] = "plan"
    args: list[Any] = Field(default_factory=list)
    kwargs: dict[str, Any] = Field(default_factory=dict)
    meta: dict[str, Any] | list[dict[str, Any]] | None = None
    item_uid: str | None = None


class Command(BaseModel):
    item: Plan | None = None
    items: list[Plan] = Field(default_factory=list, max_length=1000)
    uids: list[str] = Field(default_factory=list, max_length=1000)
    destination: str | None = None
    after: bool = False
    enabled: bool | None = None
    option: Literal["immediate", "deferred"] = "immediate"
    custom: dict[str, Any] = Field(default_factory=dict)


class SampleSelection(BaseModel):
    experiment: str = Field(min_length=1, max_length=255)
    sample: str = Field(min_length=1, max_length=255)
    create: bool = False


class BatchInput(BaseModel):
    csv: str = Field(max_length=1_000_000)


def bluesky_errors(operation):
    @wraps(operation)
    def wrapped(*args, **kwargs):
        try:
            return operation(*args, **kwargs)
        except HTTPException:
            raise
        except QueueConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        except (ValueError, csv.Error) as exc:
            raise HTTPException(422, str(exc)) from exc
        except RedisError as exc:
            raise HTTPException(503, "Bluesky experiment metadata is unavailable. Check the Redis connection.") from exc
        except Exception as exc:
            LOGGER.warning("Bluesky service request failed: %s", type(exc).__name__)
            raise HTTPException(502, "Bluesky QueueServer is unavailable. Check the ZeroMQ control address and server status.") from exc
    return wrapped


class BlueskyRoutes:
    def __init__(self):
        self.router = APIRouter(tags=["Bluesky"])
        self.config_error = False
        try:
            self.servers = {profile.id: QueueServer(profile) for profile in load_profiles()}
        except (ValueError, TypeError, AttributeError):
            LOGGER.error("Invalid Bluesky server configuration")
            self.servers = {}
            self.config_error = True
        # Subscribe before plans can start so opening the web page mid-scan
        # still has the run's start document and stream descriptors.
        self.documents = {
            server_id: LiveDocuments(server.profile.documents, server.profile.document_format)
            for server_id, server in self.servers.items()
            if server.profile.documents and not server.profile.notepad
        }
        self.experiments: dict[str, ExperimentData] = {}
        self.console_token = os.environ.get("BLUESKY_CONSOLE_TOKEN", "")
        self._add_routes()

    def server(self, server_id: str) -> QueueServer:
        if server_id not in self.servers:
            raise HTTPException(404, "Unknown Bluesky server")
        return self.servers[server_id]

    def experiment_data(self, server: QueueServer) -> ExperimentData:
        profile = server.profile
        if not profile.redis_url:
            raise HTTPException(409, "Redis is not configured for experiment metadata on this server")
        if profile.id not in self.experiments:
            self.experiments[profile.id] = ExperimentData(profile.redis_url)
        return self.experiments[profile.id]

    def _add_routes(self):
        router = self.router

        @router.get("/api/bluesky/servers")
        def servers():
            if self.config_error:
                raise HTTPException(503, "Check the BLUESKY_SERVERS configuration on the web server")
            return {"servers": [
                {"id": p.id, "label": p.label, "user_group": p.user_group, "notepad": p.notepad,
                 "documents": bool(p.documents), "redis": bool(p.redis_url), "console": bool(self.console_token)}
                for p in (server.profile for server in self.servers.values())
            ]}

        @router.get("/api/bluesky/{server_id}/state")
        @bluesky_errors
        def state(server_id: str):
            return browser_value(self.server(server_id).snapshot(), limit=None)

        @router.post("/api/bluesky/{server_id}/command/{action}")
        @bluesky_errors
        def command(server_id: str, action: str, request: Command):
            server = self.server(server_id)
            if action == "metadata":
                if server.profile.notepad:
                    raise QueueConflict("Custom metadata is disabled in notepad mode")
                with server.lock:
                    snapshot = server.snapshot()
                    count = 0
                    errors = []
                    for item in snapshot["queue"]:
                        md = item.get("kwargs", {}).get("md")
                        if item["name"] not in snapshot["plans"] or not isinstance(md, dict):
                            continue
                        new_md = {k: v for k, v in md.items() if k != "custom"}
                        if request.custom:
                            new_md["custom"] = request.custom
                        if md == new_md:
                            continue
                        changed = {**item, "kwargs": {**item["kwargs"], "md": new_md}}
                        try:
                            server.command("update", {"item": Plan.model_validate(changed).model_dump(exclude_none=True)})
                            count += 1
                        except QueueConflict:
                            errors.append(item["name"])
                    if errors:
                        raise QueueConflict(f"Updated {count} items. Could not update: {', '.join(errors)}")
                    return {"success": True, "updated": count}
            required = {"add": "item", "update": "item", "execute": "item", "add_batch": "items",
                        "remove": "uids", "move": "uids", "loop": "enabled"}
            if action not in DIRECT_ACTIONS and action not in {*required, "pause", "skip"}:
                raise HTTPException(404, "Unknown Bluesky action")
            data = request.model_dump(exclude_none=True)
            if (field := required.get(action)) and (field not in data or (field != "enabled" and not data[field])):
                raise ValueError(f"The {action} action requires {field}")
            if action == "update" and not request.item.item_uid:
                raise ValueError("Updating a plan requires its queue item UID")
            if action == "move" and (not request.destination or request.destination in request.uids):
                raise ValueError("Choose a destination outside the selected queue items")
            if action == "interrupt_kernel":
                raise HTTPException(404, "Use the IPython Console to interrupt the kernel")
            return browser_value(server.command(action, data), limit=None)

        @router.post("/api/bluesky/batches/parse")
        @bluesky_errors
        def read_batch(request: BatchInput):
            items = parse_batch(request.csv)
            return {"items": items, "plan_arguments": [repr(item) for item in items]}

        @router.post("/api/bluesky/batches/export")
        @bluesky_errors
        def write_batch(request: Command):
            plans = [item.model_dump(exclude_none=True) for item in request.items if item.item_type == "plan"]
            if not plans:
                raise ValueError("Select at least one plan to export")
            return Response(export_batch(plans), media_type="text/csv")

        @router.get("/api/bluesky/{server_id}/experiments")
        @bluesky_errors
        def experiments(server_id: str):
            server = self.server(server_id)
            with server.lock:
                return self.experiment_data(server).list()

        @router.post("/api/bluesky/{server_id}/experiments")
        @bluesky_errors
        def select_sample(server_id: str, request: SampleSelection):
            server = self.server(server_id)
            with server.lock:
                if server.profile.notepad:
                    raise QueueConflict("Experiment metadata is disabled in notepad mode")
                status = server.call("status", reload=True)
                if status.get("manager_state") != "idle":
                    raise QueueConflict("Wait for the Run Engine to be idle before changing the sample")
                return self.experiment_data(server).select(request.experiment, request.sample, request.create)

        @router.get("/api/bluesky/{server_id}/live")
        @bluesky_errors
        def live(server_id: str, after: int = -1):
            server = self.server(server_id)
            profile = server.profile
            if profile.notepad:
                raise HTTPException(409, "Live documents are disabled in notepad mode")
            with server.lock:
                result = {"version": 0, "runs": [], "rows": [], "received": None, "error": None}
                if documents := self.documents.get(server_id):
                    result = documents.snapshot(after)
                console = ""
                if profile.info:
                    monitor = server.client.console_monitor
                    if not monitor.enabled:
                        monitor.enable()
                    console = monitor.text(nlines=300)
                return {**result, "output": console}

        @router.websocket("/ws/bluesky/{server_id}/console")
        async def console(ws: WebSocket, server_id: str):
            server = self.servers.get(server_id)
            if server is None:
                await ws.close(code=1008)
                return
            await kernel_console(ws, server, self.console_token)

    def close(self):
        for documents in self.documents.values():
            documents.close()
        for experiments in self.experiments.values():
            experiments.close()
        for server in self.servers.values():
            server.close()
