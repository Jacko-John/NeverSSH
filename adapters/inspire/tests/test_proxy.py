"""Exercise the SDK's actual HTTP proxy selection and WebSocket handshake."""

import asyncio
import base64
import hashlib
import os
import tempfile
import unittest
from unittest.mock import patch

import requests
from inspire.platform.web.session.proxy import resolve_requests_proxy_config
from neverssh_inspire.socket_client import terminal_socket


class ProxyTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.events = []
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.server = await asyncio.start_server(self.accept, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        self.proxy = f"http://127.0.0.1:{self.port}"

    async def asyncTearDown(self):
        self.server.close()
        await self.server.wait_closed()

    async def accept(self, reader, writer):
        try:
            first = await reader.readexactly(1)
            if first == b"\x05":
                await reader.readexactly((await reader.readexactly(1))[0])
                writer.write(b"\x05\x00")
                header = await reader.readexactly(5)
                name = await reader.readexactly(header[-1])
                await reader.readexactly(2)
                self.events.append("SOCKS " + name.decode())
                writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x50")
                first = b""
            packet = first + await reader.readuntil(b"\r\n\r\n")
            if packet.startswith(b"CONNECT "):
                self.events.append(packet.split()[1].decode())
                writer.write(b"HTTP/1.1 200 Established\r\n\r\n")
                packet = await reader.readuntil(b"\r\n\r\n")
            self.events.append(packet.split()[1].decode())
            if b"Sec-WebSocket-Key:" in packet:
                key = packet.split(b"Sec-WebSocket-Key: ")[1].split(b"\r\n")[0]
                accept = base64.b64encode(
                    hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()
                )
                writer.write(
                    b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                    b"Connection: Upgrade\r\nSec-WebSocket-Accept: "
                    + accept
                    + b"\r\n\r\n"
                )
            else:
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    async def test_api_and_websocket_use_proxy_and_respect_no_proxy(self):
        with patch.dict(
            os.environ,
            {
                "HOME": self.home.name,
                "http_proxy": self.proxy,
                "https_proxy": self.proxy,
                "no_proxy": "127.0.0.1",
            },
            clear=True,
        ):
            self.assertEqual(resolve_requests_proxy_config()[1], "system_env")
            response = await asyncio.to_thread(
                requests.get, "http://api.invalid/list", timeout=3
            )
            self.assertEqual(response.status_code, 200)
            async with terminal_socket("ws://ws.invalid/terminal", {}):
                pass
            async with terminal_socket(f"ws://127.0.0.1:{self.port}/direct", {}):
                pass
        self.assertEqual(
            self.events,
            ["http://api.invalid/list", "ws.invalid:80", "/terminal", "/direct"],
        )

    async def test_socks_only_websocket_uses_proxy_dns(self):
        with patch.dict(
            os.environ,
            {
                "HOME": self.home.name,
                "all_proxy": f"socks5h://127.0.0.1:{self.port}",
            },
            clear=True,
        ):
            async with terminal_socket("ws://ws.invalid/terminal", {}):
                pass
        self.assertEqual(self.events, ["SOCKS ws.invalid", "/terminal"])
