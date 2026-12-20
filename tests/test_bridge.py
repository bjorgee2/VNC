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

    async def test_stalled_vnc_server_is_restarted(self):
        # A server that greets and then never answers, like a hung TightVNC.
        async def stall(reader, writer):
            writer.write(b"RFB 003.008\n")
            await writer.drain()
            await reader.read(12)
            await asyncio.sleep(2)

        srv = await asyncio.start_server(stall, "127.0.0.1", 0)
        self.addAsyncCleanup(srv.wait_closed)
        self.addCleanup(srv.close)
        port = srv.sockets[0].getsockname()[1]
        restarts = []
        saved = (cadpad_bridge.STALL_SECONDS, cadpad_bridge.windows_util.restart_vnc_service)
        cadpad_bridge.STALL_SECONDS = 0.3
        cadpad_bridge.windows_util.restart_vnc_service = lambda: (restarts.append(1), (True, "ok"))[1]
        self.addCleanup(self._restore, saved)
        app = cadpad_bridge.make_app(("127.0.0.1", port), fixes=True)
        c = TestClient(TestServer(app))
        await c.start_server()
        self.addAsyncCleanup(c.close)
        ws = await c.ws_connect("/websockify", protocols=("binary",))
        self.assertEqual((await ws.receive()).data, b"RFB 003.008\n")
        await ws.send_bytes(b"RFB 003.008\n")
        msg = await asyncio.wait_for(ws.receive(), timeout=10)
        self.assertIn(msg.type, (WSMsgType.CLOSE, WSMsgType.CLOSED))
        self.assertEqual(restarts, [1])

    def _restore(self, saved):
        cadpad_bridge.STALL_SECONDS, cadpad_bridge.windows_util.restart_vnc_service = saved

    async def test_healthy_server_is_not_restarted(self):
        restarts = []
        saved = (cadpad_bridge.STALL_SECONDS, cadpad_bridge.windows_util.restart_vnc_service)
        cadpad_bridge.STALL_SECONDS = 0.3
        cadpad_bridge.windows_util.restart_vnc_service = lambda: (restarts.append(1), (True, "ok"))[1]
        self.addCleanup(self._restore, saved)
        c = await self.client(fixes=True)
        ws = await c.ws_connect("/websockify", protocols=("binary",))
        await ws.receive()
        await ws.send_bytes(b"hello there!")
        self.assertEqual((await ws.receive()).data, b"HELLO THERE!")
        await asyncio.sleep(0.6)
        self.assertEqual(restarts, [])
        await ws.close()

    async def test_remote_desktop_hides_monitors(self):
        saved = cadpad_bridge.windows_util.session_state
        cadpad_bridge.windows_util.session_state = lambda: "remote"
        self.addCleanup(setattr, cadpad_bridge.windows_util, "session_state", saved)
        c = await self.client()
        d = await (await c.get("/monitors")).json()
        self.assertEqual(d["session"], "remote")
        self.assertEqual(d["monitors"], [])
        r = await c.post("/display", json={"width": 1000, "height": 700, "scale": 1, "mode": "virtual"})
        self.assertEqual((await r.json())["reason"], "remote")

    async def test_remote_desktop_is_taken_back_on_connect(self):
        wu = cadpad_bridge.windows_util
        names = ("session_state", "rdp_client_ip", "move_session_to_console", "restart_vnc_service")
        saved = {n: getattr(wu, n) for n in names}
        self.addCleanup(lambda: [setattr(wu, n, f) for n, f in saved.items()])
        state = {"s": "remote"}
        calls = []
        wu.session_state = lambda: state["s"]
        wu.rdp_client_ip = lambda: "10.9.9.9"
        wu.move_session_to_console = lambda: (calls.append("move"), state.update(s="console"), (True, ""))[2]
        wu.restart_vnc_service = lambda: (calls.append("restart"), (True, "ok"))[1]
        sleep = cadpad_bridge.asyncio.sleep
        cadpad_bridge.asyncio.sleep = lambda t: sleep(0)
        self.addCleanup(setattr, cadpad_bridge.asyncio, "sleep", sleep)
        c = await self.client(fixes=True)
        ws = await c.ws_connect("/websockify", protocols=("binary",))
        self.assertEqual((await ws.receive()).data, b"RFB 003.008\n")
        await ws.close()
        self.assertEqual(calls, ["move", "restart"])
        # Already on the PC's screen: nothing to do.
        ws = await c.ws_connect("/websockify", protocols=("binary",))
        await ws.receive()
        await ws.close()
        self.assertEqual(calls, ["move", "restart"])

    async def test_log_page(self):
        c = await self.client()
        cadpad_bridge.log.warning("hello from the test")
        r = await c.get("/log")
        self.assertIn("hello from the test", await r.text())

    def test_parse_target(self):
        self.assertEqual(cadpad_bridge.parse_target("localhost:5901"), ("localhost", 5901))
        self.assertEqual(cadpad_bridge.parse_target("[::1]:5900"), ("::1", 5900))
        self.assertEqual(cadpad_bridge.parse_target("pc"), ("pc", 5900))


if __name__ == "__main__":
    unittest.main()
