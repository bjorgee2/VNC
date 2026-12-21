"""Sending only the shown monitor: what the bridge tells TightVNC."""

import asyncio
import sys
import unittest
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
import cadpad_bridge  # noqa: E402
from vnc_share import VncShare, share_args  # noqa: E402

MONS = [
    {"device": "MAIN", "x": 7680, "y": 0, "w": 3840, "h": 2160, "ax": 0, "ay": 0, "primary": True},
    {"device": "LEFT", "x": 0, "y": 529, "w": 3840, "h": 2160, "ax": -7680, "ay": -529, "primary": False},
    {"device": "IPAD", "x": 11520, "y": 0, "w": 1728, "h": 1024, "ax": 3840, "ay": 0, "primary": False},
]


class FakeDisplay:
    available = False

    def monitors(self):
        return MONS

    def session_started(self):
        pass

    def session_ended(self):
        pass


class FakeVirtual:
    device = "IPAD"

    def available(self):
        return True

    def session_started(self):
        pass

    def session_ended(self):
        pass


class ShareTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        async def handle(reader, writer):
            writer.write(b"RFB 003.008\n")
            await writer.drain()
            await reader.read(100)
            writer.close()

        self.tcp = await asyncio.start_server(handle, "127.0.0.1", 0)
        port = self.tcp.sockets[0].getsockname()[1]
        self.cmds = []
        self.share = VncShare(runner=lambda a: (self.cmds.append(a), (True, ""))[1], finder=lambda: "tvnserver.exe")
        wu = cadpad_bridge.windows_util
        self.saved = (wu.is_locked, wu.session_state)
        self.locked = False
        wu.is_locked = lambda: self.locked
        wu.session_state = lambda: "console"
        app = cadpad_bridge.make_app(("127.0.0.1", port), display=FakeDisplay(), virtual=FakeVirtual(),
                                     share=self.share)
        self.c = TestClient(TestServer(app))
        await self.c.start_server()

    async def asyncTearDown(self):
        await self.c.close()
        self.tcp.close()
        await self.tcp.wait_closed()
        cadpad_bridge.windows_util.is_locked, cadpad_bridge.windows_util.session_state = self.saved

    def test_args(self):
        self.assertEqual(share_args(None), ["-sharefull"])
        self.assertEqual(share_args({"primary": True}), ["-shareprimary"])
        self.assertEqual(share_args(MONS[1]), ["-sharerect", "3840x2160+-7680+-529"])

    async def test_follows_ipad_lock_and_choice(self):
        ws = await self.c.ws_connect("/websockify", protocols=("binary",))
        await ws.receive()
        self.assertEqual(self.cmds[-1], ["-sharerect", "1728x1024+3840+0"])     # the iPad monitor
        d = await (await self.c.get("/monitors")).json()
        self.assertEqual(d["shared"], "IPAD")

        self.locked = True                                                     # sign-in screen
        await self.c.get("/monitors")
        self.assertEqual(self.cmds[-1], ["-shareprimary"])
        self.locked = False
        await self.c.get("/monitors")
        self.assertEqual(self.cmds[-1], ["-sharerect", "1728x1024+3840+0"])

        r = await self.c.post("/share", json={"choice": "LEFT"})
        self.assertEqual((await r.json())["shared"], "LEFT")
        r = await self.c.post("/share", json={"choice": "all"})
        self.assertEqual(self.cmds[-1], ["-sharefull"])
        n = len(self.cmds)
        await self.c.get("/monitors")
        self.assertEqual(len(self.cmds), n)                                    # no repeats
        await ws.close()

    async def test_gives_up_after_failures(self):
        share = VncShare(runner=lambda a: (False, "control password"), finder=lambda: "x.exe")
        for _ in range(3):
            self.assertFalse(share.apply({"primary": True}, "MAIN"))
        self.assertFalse(share.available())


if __name__ == "__main__":
    unittest.main()
