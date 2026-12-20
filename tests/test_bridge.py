"""Bridge tests: static files, WebSocket <-> TCP relay, client allowlist.

Run: python -m unittest discover -s tests
"""

import asyncio
import sys
import unittest
from pathlib import Path

from aiohttp import WSMsgType
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
import cadpad_bridge  # noqa: E402


class BridgeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # A TCP "VNC server" that greets and then echoes in upper case.
        async def handle(reader, writer):
            writer.write(b"RFB 003.008\n")
            await writer.drain()
            while data := await reader.read(1024):
                writer.write(data.upper())
                await writer.drain()
            writer.close()

        self.tcp = await asyncio.start_server(handle, "127.0.0.1", 0)
        self.port = self.tcp.sockets[0].getsockname()[1]

    async def asyncTearDown(self):
        self.tcp.close()
        await self.tcp.wait_closed()

    async def client(self, **kw):
        app = cadpad_bridge.make_app(("127.0.0.1", self.port), **kw)
        c = TestClient(TestServer(app))
        await c.start_server()
        self.addAsyncCleanup(c.close)
        return c

    async def test_serves_client(self):
        c = await self.client()
        r = await c.get("/")
        self.assertEqual(r.status, 200)
        self.assertIn("CADPad", await r.text())
        r = await c.get("/js/gestures.js")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.headers["Cache-Control"], "no-cache")
        r = await c.get("/../host/cadpad_bridge.py")
        self.assertNotEqual(r.status, 200)

    async def test_relays_binary(self):
        c = await self.client()
        ws = await c.ws_connect("/websockify", protocols=("binary",))
        self.assertEqual(ws.protocol, "binary")
        msg = await ws.receive()
        self.assertEqual(msg.type, WSMsgType.BINARY)
        self.assertEqual(msg.data, b"RFB 003.008\n")
        await ws.send_bytes(b"hello")
        msg = await ws.receive()
        self.assertEqual(msg.data, b"HELLO")
        await ws.close()

    async def test_unreachable_vnc_closes_cleanly(self):
        self.tcp.close()
        await self.tcp.wait_closed()
        c = await self.client()
        ws = await c.ws_connect("/websockify")
        msg = await ws.receive()
        self.assertIn(msg.type, (WSMsgType.CLOSE, WSMsgType.CLOSED))

    async def test_reports_immediate_close_as_loopback_problem(self):
        # TightVNC with "Allow loopback connections" off: accept, then close.
        async def slam(reader, writer):
            writer.close()

        srv = await asyncio.start_server(slam, "127.0.0.1", 0)
        self.addAsyncCleanup(srv.wait_closed)
        self.addCleanup(srv.close)
        app = cadpad_bridge.make_app(("127.0.0.1", srv.sockets[0].getsockname()[1]))
        c = TestClient(TestServer(app))
        await c.start_server()
        self.addAsyncCleanup(c.close)
        self.assertEqual(await (await c.get("/status")).json(), {})
        ws = await c.ws_connect("/websockify")
        msg = await ws.receive()
        self.assertIn(msg.type, (WSMsgType.CLOSE, WSMsgType.CLOSED))
        st = await (await c.get("/status")).json()
        self.assertIn("Allow loopback connections", st["error"])

    async def test_unreachable_is_reported(self):
        self.tcp.close()
        await self.tcp.wait_closed()
        c = await self.client()
        ws = await c.ws_connect("/websockify")
        await ws.receive()
        st = await (await c.get("/status")).json()
        self.assertIn("Cannot reach the VNC server", st["error"])

    async def test_allowlist_refuses_other_networks(self):
        c = await self.client(allow=["10.0.0.0/8"])
        r = await c.get("/")
        self.assertEqual(r.status, 403)

    def test_parse_target(self):
        self.assertEqual(cadpad_bridge.parse_target("localhost:5901"), ("localhost", 5901))
        self.assertEqual(cadpad_bridge.parse_target("[::1]:5900"), ("::1", 5900))
        self.assertEqual(cadpad_bridge.parse_target("pc"), ("pc", 5900))


if __name__ == "__main__":
    unittest.main()
