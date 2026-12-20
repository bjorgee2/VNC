"""Resolution matching: mode choice, Windows struct layout, apply/restore cycle."""

import asyncio
import ctypes
import sys
import tempfile
import unittest
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
import cadpad_bridge  # noqa: E402
from display import DEVMODEW, DisplayManager, Mode, pick_mode  # noqa: E402

# A typical 16:9 monitor's list (plus GPU-scaled 4:3 / 5:4 / 16:10 modes).
MONITOR = [Mode(w, h, f) for (w, h) in [
    (3840, 2160), (2560, 1440), (1920, 1200), (1920, 1080), (1680, 1050), (1600, 1200),
    (1600, 900), (1440, 900), (1366, 768), (1280, 1024), (1280, 960), (1280, 800),
    (1280, 720), (1024, 768), (800, 600)] for f in (60, 30)]

IPAD_11 = (1122, 820)   # stage in CSS px: iPad 11" landscape minus the toolbar
IPAD_13 = (1308, 1024)


class FakeDisplay:
    def __init__(self, modes, current):
        self._modes, self.cur, self.applied = modes, current, []

    def modes(self, device=None):
        return self._modes

    def current(self, device=None):
        return self.cur

    def apply(self, m, device=None):
        self.applied.append((m, device))
        self.cur = m
        return True

    def monitors(self):
        return [{"device": "\\\\.\\DISPLAY2", "x": -1920, "y": 200, "w": 1920, "h": 1080, "primary": False},
                {"device": "\\\\.\\DISPLAY1", "x": 0, "y": 0, "w": 3840, "h": 2160, "primary": True}]


class PickModeTest(unittest.TestCase):
    def test_devmode_layout_matches_windows(self):
        self.assertEqual(ctypes.sizeof(DEVMODEW), 220)
        self.assertEqual(DEVMODEW.dmPelsWidth.offset, 172)
        self.assertEqual(DEVMODEW.dmDisplayFrequency.offset, 184)

    def test_ipad_prefers_its_shape(self):
        w, h = IPAD_11
        m = pick_mode(MONITOR, w / h, w * 1.5)
        self.assertEqual((m.width, m.height, m.freq), (1600, 1200, 60))

    def test_scale_changes_size_not_shape(self):
        w, h = IPAD_11
        m = pick_mode(MONITOR, w / h, w * 1.0)
        self.assertEqual((m.width, m.height), (1024, 768))  # same 4:3 shape, smaller

    def test_widescreen_viewer_gets_widescreen(self):
        m = pick_mode(MONITOR, 16 / 9, 1900)
        self.assertEqual((m.width, m.height), (1920, 1080))

    def test_only_16_9_modes_still_works(self):
        modes = [Mode(1920, 1080), Mode(2560, 1440), Mode(1280, 720)]
        w, h = IPAD_13
        self.assertEqual(pick_mode(modes, w / h, w * 1.5), Mode(1920, 1080))

    def test_monitors_normalized_to_framebuffer_origin(self):
        mons = DisplayManager(backend=FakeDisplay(MONITOR, Mode(3840, 2160)),
                              state_file=Path(tempfile.gettempdir()) / "cadpad-none.json").monitors()
        self.assertEqual([(m["x"], m["y"], m["primary"]) for m in mons], [(1920, 0, True), (0, 200, False)])

    def test_no_modes(self):
        self.assertIsNone(pick_mode([], 1.4, 1600))


class ManagerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "orig.json"
        self.fake = FakeDisplay(MONITOR, Mode(3840, 2160, 60))

    def tearDown(self):
        self.tmp.cleanup()

    def manager(self):
        dm = DisplayManager(backend=self.fake, state_file=self.state)
        dm.RESTORE_DELAY = 0.05
        return dm

    async def test_apply_then_restore_after_last_session(self):
        dm = self.manager()
        dm.session_started()
        r = dm.request(*IPAD_11, 1.5)
        self.assertEqual(r, {"ok": True, "mode": "1600x1200@60Hz", "changed": True})
        self.assertTrue(self.state.exists())
        # same request again: nothing to do
        self.assertFalse(dm.request(*IPAD_11, 1.5)["changed"])
        dm.session_ended()
        await asyncio.sleep(0.1)
        self.assertEqual(self.fake.cur, Mode(3840, 2160, 60))
        self.assertFalse(self.state.exists())

    async def test_quick_reconnect_does_not_flicker(self):
        dm = self.manager()
        dm.session_started()
        dm.request(*IPAD_11, 1.5)
        dm.session_ended()
        dm.session_started()          # reconnect before the restore delay
        await asyncio.sleep(0.1)
        self.assertEqual(self.fake.cur.width, 1600)
        self.assertEqual(len(self.fake.applied), 1)

    async def test_per_monitor_request_and_restore(self):
        dm = self.manager()
        dm.session_started()
        dm.request(*IPAD_11, 1.5, "\\\\.\\DISPLAY2")
        self.assertEqual(self.fake.applied[-1][1], "\\\\.\\DISPLAY2")
        dm.session_ended()
        await asyncio.sleep(0.1)
        self.assertEqual(self.fake.applied[-1], (Mode(3840, 2160, 60), "\\\\.\\DISPLAY2"))

    def test_recovers_after_abrupt_exit(self):
        dm = self.manager()
        dm.request(*IPAD_11, 1.5)     # bridge "crashes" here: state file stays
        self.assertEqual(self.fake.cur.width, 1600)
        self.manager()                # next start restores the original mode
        self.assertEqual(self.fake.cur, Mode(3840, 2160, 60))
        self.assertFalse(self.state.exists())

    def test_disabled(self):
        dm = DisplayManager(enabled=False, backend=self.fake, state_file=self.state)
        self.assertFalse(dm.request(*IPAD_11, 1.5)["ok"])
        self.assertEqual(self.fake.applied, [])

    async def test_endpoint(self):
        app = cadpad_bridge.make_app(("127.0.0.1", 1), display=self.manager())
        c = TestClient(TestServer(app))
        await c.start_server()
        self.addAsyncCleanup(c.close)
        r = await c.post("/display", json={"width": 1122, "height": 820, "scale": 1.5})
        self.assertEqual((await r.json())["mode"], "1600x1200@60Hz")
        r = await c.post("/display", json={"nope": 1})
        self.assertEqual(r.status, 400)
        r = await c.post("/display", json={"width": 1, "height": 1, "device": "\\\\.\\EVIL"})
        self.assertEqual(r.status, 400)
        r = await c.get("/monitors")
        self.assertEqual(len((await r.json())["monitors"]), 2)


if __name__ == "__main__":
    unittest.main()
