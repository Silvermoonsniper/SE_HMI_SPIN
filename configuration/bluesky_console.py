"""Browser access to a QueueServer's existing IPython kernel."""

import asyncio
import contextlib
import hmac
from queue import Empty

from fastapi import WebSocket, WebSocketDisconnect
from jupyter_client import AsyncKernelClient

from configuration.bluesky_queue import QueueServer
from configuration.bluesky_stream import browser_value


async def kernel_console(ws: WebSocket, server: QueueServer, token: str) -> None:
    if not token or server.profile.notepad:
        await ws.close(code=1008)
        return
    await ws.accept()
    client = AsyncKernelClient()
    tasks = []
    send_lock = asyncio.Lock()

    async def send(message):
        async with send_lock:
            await ws.send_json(message)

    try:
        credentials = await asyncio.wait_for(ws.receive_json(), timeout=10)
        candidate = credentials.get("token", "") if isinstance(credentials, dict) else ""
        if not isinstance(candidate, str) or not hmac.compare_digest(candidate.encode(), token.encode()):
            await ws.close(code=1008, reason="Invalid console token")
            return
        info = await asyncio.to_thread(server.kernel_info)
        client.load_connection_info(info)
        client.start_channels()
        await client.wait_for_ready(timeout=8)
        await send({"type": "connected"})

        async def forward(get_message):
            while True:
                try:
                    message = await get_message(timeout=0.5)
                except Empty:
                    continue
                kind = message.get("msg_type") or message.get("header", {}).get("msg_type")
                if kind in {"stream", "error", "execute_result", "display_data", "update_display_data",
                            "clear_output", "status", "input_request", "complete_reply", "inspect_reply", "execute_reply"}:
                    content = message.get("content", {})
                    if "data" in content:
                        data = content["data"]
                        content = {**content, "data": {k: data[k] for k in ("text/plain", "image/png", "image/jpeg") if k in data}}
                    await send({"type": kind, "content": browser_value(content),
                                "parent": message.get("parent_header", {}).get("msg_id")})

        async def receive():
            while True:
                command = await ws.receive_json()
                kind = command.get("type")
                code = command.get("code", "")
                if not isinstance(code, str) or len(code) > 100_000:
                    continue
                if kind == "execute":
                    client.execute(code, allow_stdin=True)
                elif kind == "input":
                    client.input(code)
                elif kind in {"complete", "inspect"}:
                    position = command.get("cursor", len(code))
                    if isinstance(position, int) and 0 <= position <= len(code):
                        getattr(client, kind)(code, cursor_pos=position)
                elif kind == "interrupt":
                    try:
                        await asyncio.to_thread(server.call, "kernel_interrupt", interrupt_task=True, interrupt_plan=False)
                    except Exception as exc:
                        await send({"type": "notice", "message": str(exc)})

        tasks = [asyncio.create_task(coro) for coro in (
            receive(), forward(client.get_iopub_msg), forward(client.get_shell_msg), forward(client.get_stdin_msg),
        )]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    except Exception as exc:
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await send({"type": "notice", "message": str(exc)[:500] or "Kernel connection timed out"})
            await ws.close(code=1011)
    finally:
        for task in tasks:
            task.cancel()
        if client.channels_running:
            client.stop_channels()
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.gather(*tasks, return_exceptions=True)
