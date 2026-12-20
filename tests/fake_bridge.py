"""Run the real bridge with a simulated Windows display setup (for e2e tests).

Usage: python fake_bridge.py PORT VNC_PORT LOCKFILE
Monitors (fit the fake VNC server's 1600x1000 picture):
  main    \\\\.\\DISPLAY1  1000x1000 at (0, 0)      primary
  virtual \\\\.\\DISPLAY9   600x900  at (1000, 100)  created by "ensure"
The PC counts as locked while LOCKFILE exists.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
from aiohttp import web  # noqa: E402

import cadpad_bridge  # noqa: E402
import windows_util  # noqa: E402
from display import DisplayManager, Mode  # noqa: E402
from virtual_display import VirtualMonitorManager  # noqa: E402

port, vnc_port, lockfile = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
MAIN = {"device": "\\\\.\\DISPLAY1", "x": 0, "y": 0, "w": 1000, "h": 1000, "primary": True}
VIRT = {"device": "\\\\.\\DISPLAY9", "x": 1000, "y": 100, "w": 600, "h": 900, "primary": False}
moved = []


SCALE = float(os.environ.get("CADPAD_FAKE_SCALE", "1"))  # simulate display scaling


class Backend:
    def monitors(self):
        return [{**m, **{k: int(m[k] * SCALE) for k in ("x", "y", "w", "h")}} for m in (MAIN, VIRT)]

    def current(self, device=None):
        return Mode(1000, 1000)

    def modes(self, device=None):
        return [Mode(1000, 1000)]

    def apply(self, mode, device=None):
        return True


class FakeVM(VirtualMonitorManager):
    def available(self):
        return True

    async def ensure(self, w, h, scale):
        self.device = VIRT["device"]
        return {"ok": True, "virtual": True, "device": self.device, "mode": "600x900@60Hz",
                "changed": True, "created": True}


windows_util.is_locked = lambda: os.path.exists(lockfile)
windows_util.move_app_to = lambda rect: moved.append(rect) or "SOLIDWORKS Premium"
# Remote Desktop is "in use" while LOCKFILE.rdp exists; "Bring Windows here" ends it.
rdp = lockfile + ".rdp"
windows_util.session_state = lambda: "remote" if os.path.exists(rdp) else "console"
windows_util.move_session_to_console = lambda: (os.remove(rdp), (True, ""))[1]
display = DisplayManager(backend=Backend(), state_file=Path(lockfile + ".state"))
vm = FakeVM(display)
app = cadpad_bridge.make_app(("127.0.0.1", vnc_port), display=display, virtual=vm)
print("ready", flush=True)
web.run_app(app, host="127.0.0.1", port=port, print=None)
