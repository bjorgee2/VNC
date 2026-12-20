"""Virtual monitor manager against a simulated Parsec driver, registry and Windows."""

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
import virtual_display as vd  # noqa: E402
from display import DisplayManager, Mode  # noqa: E402

MAIN = {"device": "\\\\.\\DISPLAY1", "x": 0, "y": 0, "w": 3840, "h": 2160, "primary": True}
BUILTIN = [Mode(1920, 1080), Mode(2560, 1440), Mode(1280, 720), Mode(1600, 900)]


class World:
    """Fake Windows: monitors, per-device modes, a driver and its registry."""

    def __init__(self):
        self.virtual = []          # device names of virtual monitors present
        self.registry = {}         # slot -> (w, h, hz, stamp)
        self.loaded_custom = []    # custom modes the driver read at its last start
        self.applied = []
        self.restarts = 0
        self.driver_ok = True
        self.ping_fails = 0

    # display backend
    def monitors(self):
        out = [MAIN]
        for i, d in enumerate(self.virtual):
            out.append({"device": d, "x": 3840 + 2000 * i, "y": 0, "w": 1920, "h": 1080, "primary": False})
        return out

    def current(self, device=None):
        return Mode(3840, 2160)

    def modes(self, device=None):
        if device in self.virtual:
            return BUILTIN + [Mode(w, h, hz) for (w, h, hz) in self.loaded_custom]
        return [Mode(3840, 2160)]

    def apply(self, mode, device=None):
        self.applied.append((mode, device))
        return True

    # driver
    def driver(self):
        world = self

        class Driver:
            def __init__(self):
                if not world.driver_ok:
                    raise vd.DriverError("not installed")
                self.pings = 0

            def version(self):
                return 45

            def add(self):
                world.virtual.append(f"\\\\.\\DISPLAY{9 + len(world.virtual)}")
                return len(world.virtual) - 1

            def remove(self, idx):
                if idx >= len(world.virtual):
                    raise vd.DriverError("no such display")
                world.virtual.pop(idx)

            def update(self):
                self.pings += 1
                if world.ping_fails:
                    world.ping_fails -= 1
                    raise vd.DriverError("timed out")

            def close(self):
                pass

        return Driver()

    # registry
    def reg(self):
        world = self

        class Reg:
            def slots(self):
                return dict(world.registry)

            def write(self, slot, w, h, hz=60):
                world.registry[slot] = (w, h, hz, len(world.registry) + 1)

        return Reg()

    def restart(self):
        self.restarts += 1
        self.loaded_custom = [(w, h, hz) for (w, h, hz, _s) in self.registry.values()]
        self.virtual.clear()   # restarting the adapter drops its monitors
        return True


class VirtualTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        vd.time.sleep = lambda s: None  # no real waiting in tests
        self.w = World()
        self.tmp = tempfile.TemporaryDirectory()
        dm = DisplayManager(backend=self.w, state_file=Path(self.tmp.name) / "s.json")
        self.vm = vd.VirtualMonitorManager(dm, driver_factory=self.w.driver,
                                           registry_factory=self.w.reg, restarter=self.w.restart)
        self.vm.REMOVE_DELAY = 0.05
        self.addCleanup(self.vm.shutdown)
        self.addCleanup(self.tmp.cleanup)

    async def test_first_connect_adds_exact_ipad_mode(self):
        self.assertTrue(self.vm.available())
        r = await self.vm.ensure(1122, 820, 1.5)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["mode"], "1680x1232@60Hz")   # iPad 11" shape, x1.5
        self.assertEqual(self.w.restarts, 1)              # custom mode needed a reload
        self.assertEqual(self.w.applied[-1], (Mode(1680, 1232, 60), r["device"]))
        self.assertEqual(self.w.virtual, [r["device"]])

    async def test_second_connect_reuses_mode_without_restart(self):
        await self.vm.ensure(1122, 820, 1.5)
        self.vm._remove()
        r = await self.vm.ensure(1122, 820, 1.5)
        self.assertTrue(r["created"])
        self.assertEqual(self.w.restarts, 1)

    async def test_keepalive_pings_while_present(self):
        await self.vm.ensure(1122, 820, 1.5)
        await asyncio.sleep(0.35)
        self.assertGreaterEqual(self.vm.driver.pings, 2)

    async def test_keepalive_survives_a_slow_call(self):
        self.w.ping_fails = 2
        await self.vm.ensure(1122, 820, 1.5)
        await asyncio.sleep(0.6)
        self.assertGreaterEqual(self.vm.driver.pings, 4)   # kept pinging after failures

    async def test_vanished_monitor_is_added_again(self):
        r1 = await self.vm.ensure(1122, 820, 1.5)
        self.w.virtual.clear()                            # Windows dropped it
        r2 = await self.vm.ensure(1122, 820, 1.5)
        self.assertTrue(r2["ok"] and r2["created"], r2)
        self.assertEqual(self.w.virtual, [r2["device"]])
        self.assertEqual(r1["device"], r2["device"])

    async def test_removed_after_last_ipad_leaves(self):
        self.vm.session_started()
        await self.vm.ensure(1122, 820, 1.5)
        self.vm.session_ended()
        await asyncio.sleep(0.2)
        self.assertEqual(self.w.virtual, [])
        self.assertIsNone(self.vm.device)

    async def test_reconnect_keeps_monitor(self):
        self.vm.session_started()
        await self.vm.ensure(1122, 820, 1.5)
        self.vm.session_ended()
        self.vm.session_started()
        await asyncio.sleep(0.2)
        self.assertEqual(len(self.w.virtual), 1)

    async def test_no_driver(self):
        self.w.driver_ok = False
        self.assertFalse(self.vm.available())

    def test_driver_found_later(self):
        self.w.driver_ok = False                 # e.g. Windows is in Remote Desktop
        self.assertFalse(self.vm.available())
        self.w.driver_ok = True
        self.assertFalse(self.vm.available())    # not re-checked straight away
        self.vm._probed_at -= 20
        self.assertTrue(self.vm.available())

    async def test_failure_cleans_up(self):
        self.w.apply = lambda mode, device=None: False
        r = await self.vm.ensure(1122, 820, 1.5)
        self.assertFalse(r["ok"])
        self.assertEqual(self.w.virtual, [])

    def test_slot_policy_never_overwrites_user_slots(self):
        reg = self.w.reg()
        for i in range(5):
            self.w.registry[i] = (1000 + i, 800, 60, 0)   # user's own, no CADPad stamp
        self.assertFalse(vd.ensure_custom_mode(reg, 1680, 1232))
        self.w.registry[3] = (1, 1, 60, 5)                  # one CADPad slot
        self.assertTrue(vd.ensure_custom_mode(reg, 1680, 1232))
        self.assertEqual(self.w.registry[3][:2], (1680, 1232))

    def test_helpers(self):
        self.assertEqual(vd.remove_payload(1), b"\x00\x01")
        self.assertEqual(vd.desired_size(1308, 1024, 1.5), (1960, 1536))
        self.assertEqual(vd.desired_size(500, 400, 1.0), (1024, 816))
        g = vd.GUID.parse(vd.VDD_ADAPTER_GUID)
        self.assertEqual((g.Data1, g.Data2, g.Data3, bytes(g.Data4).hex()),
                         (0x00b41627, 0x04c4, 0x429e, "a26e0265cf50c8fa"))


if __name__ == "__main__":
    unittest.main()
