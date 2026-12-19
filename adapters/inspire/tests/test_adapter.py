"""Verify the terminal wire and error paths without platform credentials."""

import asyncio
import contextlib
import io
import json
import os
import shlex
import signal
import unittest
from unittest.mock import AsyncMock, patch

from neverssh_inspire import cli, terminal


def output(text):
    return 1, json.dumps(["stdout", text]).encode()


class TerminalTest(unittest.IsolatedAsyncioTestCase):
    def test_interpreter_runs_directly_unless_uv_is_requested(self):
        bootstrap = "print('ready')"
        flags = ["-I", "-B", "-u", "-c", bootstrap]
        for python in ("python3", "/opt/custom env/bin/python"):
            direct = terminal.worker_command(None, python, bootstrap)
            self.assertEqual(shlex.split(direct), [python, *flags])
            offline = terminal.worker_command("/my tools/uv", python, bootstrap)
            self.assertEqual(
                shlex.split(offline),
                [
                    "/my tools/uv",
                    "--quiet",
                    "run",
                    "--no-project",
                    "--no-config",
                    "--offline",
                    "--no-python-downloads",
                    "--python",
                    python,
                    "python",
                    *flags,
                ],
            )

    async def test_split_startup_echo_ping_and_exit(self):
        socket = AsyncMock()
        socket.recv_frame.side_effect = [
            (1, b'["setup",{}]'),
            (9, b"check"),
            output("prompt\\036nonce\\037\x1en"),
            output('once\x1f{"type":"hel'),
            output('lo"}\n{"type":"bye"}\n\x1e'),
            output("nonce:0\x1f\n"),
        ]
        initial = await terminal.start(socket, "worker", "nonce")
        result = io.BytesIO()
        await terminal.forward_output(socket, initial, "nonce", result)
        socket.send_pong.assert_awaited_once_with(b"check")
        self.assertEqual(result.getvalue(), b'{"type":"hello"}\n{"type":"bye"}\n')

    async def test_failed_shutdown_cannot_confirm_cleanup(self):
        for tail in [output("\x1enonce:1\x1f\n"), (8, b""), (1, b'["disconnect",1]')]:
            socket = AsyncMock()
            socket.recv_frame.return_value = tail
            result = io.BytesIO()
            with self.assertRaises(terminal.AdapterError):
                await terminal.forward_output(
                    socket, '{"type":"bye"}\n', "nonce", result
                )
            self.assertEqual(result.getvalue(), b"")

    async def test_chunked_unicode_and_closed_input(self):
        reader = asyncio.StreamReader()
        payload = "a" * (terminal.INPUT_CHUNK - 1) + "🍀中文\n"
        reader.feed_data(payload.encode())
        reader.feed_eof()
        socket = AsyncMock()
        with self.assertRaises(terminal.AdapterError):
            await terminal.forward_input(socket, reader)
        messages = [
            json.loads(call.args[0]) for call in socket.send_text.await_args_list
        ]
        self.assertTrue(all(tag == "stdin" for tag, _ in messages))
        self.assertEqual("".join(chunk for _, chunk in messages), payload)

    async def test_reject_large_records_and_control_characters(self):
        with self.assertRaises(terminal.AdapterError):
            terminal.worker_command("uv\r", "python3", "bootstrap")
        with self.assertRaises(terminal.AdapterError):
            terminal.worker_command(None, "python3\n", "bootstrap")
        with self.assertRaises(terminal.AdapterError):
            terminal.worker_command(None, "python3", "bad\rcommand")
        with self.assertRaises(terminal.AdapterError):
            await terminal.forward_output(
                AsyncMock(), "x" * (terminal.MAX_RECORD + 1), "n", io.BytesIO()
            )


class AccountTest(unittest.TestCase):
    def test_stopped_notebook_and_sdk_errors_do_not_open_terminals_or_leak_urls(self):
        argv = [
            "adapter",
            "--account",
            "test",
            "--workspace",
            "space",
            "--notebook",
            "box",
        ]
        for failure in (None, RuntimeError("https://example.invalid/?token=private")):
            stderr = io.StringIO()
            with (
                patch.dict(os.environ, NEVERSSH_WORKER_BOOTSTRAP="bootstrap"),
                patch.object(cli.sys, "argv", argv),
                patch.object(signal, "signal"),
                patch.object(cli.logging, "disable"),
                patch.object(cli, "InspireClient") as client,
                patch.object(cli, "_jupyter_terminal") as create,
                contextlib.redirect_stderr(stderr),
            ):
                get = client.return_value.__enter__.return_value.notebooks.get
                get.side_effect = failure
                get.return_value.status = "STOPPED"
                self.assertEqual(cli.main(), 1)
                client.assert_called_once_with(account="test")
                get.assert_called_once_with("box", workspace="space")
                create.assert_not_called()
                self.assertNotIn("private", stderr.getvalue())
                self.assertIn(
                    "RuntimeError" if failure else "RUNNING", stderr.getvalue()
                )
