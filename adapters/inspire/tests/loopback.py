"""A private local Terminado endpoint in place of the authenticated Notebook."""

import asyncio
import os
import runpy
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import tornado.httpserver
import tornado.netutil
import tornado.web
from inspire.platform.web.pty_socket import WebSocketClient
from inspire.sdk import NotebookRef
from terminado import TermSocket, UniqueTermManager


async def serve(home, connect, endpoint, session, command):
    manager = UniqueTermManager(
        shell_command=["/bin/bash", "--noprofile", "--norc", "-i"],
        term_settings={"cwd": home},
        extra_env={
            "HOME": home,
            "HISTFILE": "/dev/null",
            "PS1": "test> ",
            "PATH": str(Path(home) / "bin"),
        },
    )
    app = tornado.web.Application(
        [(r"/terminals/websocket/(.*)", TermSocket, {"term_manager": manager})]
    )
    server = tornado.httpserver.HTTPServer(app)
    # Keep the socket name below the macOS limit, even under a long TMPDIR.
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        path = str(Path(directory) / "websocket")
        server.add_socket(tornado.netutil.bind_unix_socket(path, mode=0o600))

        async def unix_connection(*args, **kwargs):
            return await asyncio.open_unix_connection(path)

        try:
            # Use the SDK's real WebSocket framing, replacing only TCP and proxy lookup.
            with (
                patch.object(WebSocketClient, "_proxy_url", return_value=""),
                patch.object(asyncio, "open_connection", new=unix_connection),
            ):
                await connect(endpoint, session, command)
        finally:
            server.stop()
            await manager.shutdown()


def main():
    home = sys.argv.pop(1)
    application = sys.argv.pop(1)
    sys.path.insert(0, application)
    from neverssh_inspire import cli

    assert cli.__file__.startswith(application)
    connect = cli.connect
    ref = NotebookRef("lab", "test", "https://example.invalid", "opaque-key", "w1")
    notebook = SimpleNamespace(name="lab", ref=ref, status="RUNNING")
    space = SimpleNamespace(name="研究空间", ref="w1")
    listing = "NEVERSSH_DISCOVER" in os.environ
    dynamic = "NEVERSSH_TARGET" in os.environ

    async def loopback(endpoint, session, command):
        await serve(home, connect, endpoint, session, command)

    with (
        patch.object(cli, "InspireClient") as factory,
        patch.object(cli, "get_web_session", return_value=None),
        patch.object(cli, "_jupyter_terminal") as create,
        patch.object(cli, "connect", new=loopback),
    ):
        client = factory.return_value.__enter__.return_value
        client.workspaces.list.return_value = SimpleNamespace(
            items=[space], next_cursor=None
        )
        client.notebooks.iter.return_value = [notebook]
        client.notebooks.get.return_value = notebook
        create.return_value.__enter__.return_value = SimpleNamespace(
            ws_url="ws://localhost/terminals/websocket/1"
        )
        try:
            runpy.run_path(application, run_name="__main__")
        except SystemExit as exit_status:
            result = exit_status.code
        factory.assert_called_once_with(account="test")
        if listing:
            create.assert_not_called()
            client.notebooks.get.assert_not_called()
        elif dynamic:
            client.notebooks.get.assert_called_once_with(ref, workspace=None)
        else:
            client.notebooks.get.assert_called_once_with("lab", workspace=space.name)
        return result


if __name__ == "__main__":
    sys.exit(main())
