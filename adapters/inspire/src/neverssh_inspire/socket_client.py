"""Retain the SDK's authenticated PTY protocol when the system has only SOCKS5."""

import asyncio
import ssl
from urllib.parse import unquote, urlsplit

from inspire.platform.web.pty_socket import AsyncWebSocketClient, WebSocketClient

from .terminal import AdapterError


def terminal_socket(url, headers):
    # The SDK already honors explicit Inspire settings and NO_PROXY. Its native
    # connector supports HTTP(S) CONNECT but rejects SOCKS URLs.
    proxy = urlsplit(WebSocketClient._proxy_url(url))
    if proxy.scheme in ("socks", "socks5", "socks5h"):
        return SocksTerminal(url, headers, proxy)
    return AsyncWebSocketClient(url, headers, timeout=15)


class SocksTerminal(AsyncWebSocketClient):
    def __init__(self, url, headers, proxy):
        super().__init__(url, headers, timeout=15)
        self.proxy = proxy

    async def _connect(self):
        import socks
        from inspire.platform.web.pty_socket import (
            _handshake_request,
            _validate_handshake,
        )

        target = urlsplit(self.url)
        proxy = self.proxy
        if (
            not target.hostname
            or target.scheme not in ("ws", "wss")
            or not proxy.hostname
        ):
            raise AdapterError("Invalid terminal or SOCKS proxy address.")
        tls = target.scheme == "wss"
        sock = await asyncio.to_thread(
            socks.create_connection,
            (target.hostname, target.port or (443 if tls else 80)),
            timeout=self.timeout,
            proxy_type=socks.SOCKS5,
            proxy_addr=proxy.hostname,
            proxy_port=proxy.port or 1080,
            proxy_rdns=True,
            proxy_username=unquote(proxy.username or ""),
            proxy_password=unquote(proxy.password or ""),
        )
        try:
            sock.setblocking(False)
            self.reader, self.writer = await asyncio.open_connection(
                sock=sock,
                ssl=ssl.create_default_context() if tls else None,
                server_hostname=target.hostname if tls else None,
            )
        except BaseException:
            sock.close()
            raise
        request, key = _handshake_request(target, self.headers)
        await self._write(request)
        _validate_handshake(await self._response(), key)
