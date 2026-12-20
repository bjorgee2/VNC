"""Windows displays: list monitors, and match a monitor's resolution to the iPad.

TightVNC shares the desktop at whatever resolution Windows is using, so the
bridge changes the display mode itself (ChangeDisplaySettingsEx) and puts the
original mode back when the last iPad disconnects or the bridge stops. The
change is not saved to the registry, so a reboot also restores it.

With several monitors, TightVNC sends the whole virtual desktop as one wide
picture; list_monitors() tells the iPad where each monitor sits in it, so the
iPad can show one monitor at a time.
"""

from __future__ import annotations

import asyncio
import atexit
import ctypes
import json
import logging
import math
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

log = logging.getLogger("cadpad")

if sys.platform == "win32":
    # Physical pixels everywhere (what TightVNC captures), not DPI-scaled ones.
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except (AttributeError, OSError):
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except (AttributeError, OSError):
            pass


@dataclass(frozen=True)
class Mode:
    width: int
    height: int
    freq: int = 60
    bpp: int = 32

    def __str__(self) -> str:
        return f"{self.width}x{self.height}@{self.freq}Hz"


def pick_mode(modes: list[Mode], aspect: float, target_width: float) -> Mode | None:
    """Best display mode for a viewer with this aspect ratio (w/h).

    Shape matters most (wrong shape = black bars and a smaller picture on the
    iPad); after that, the width closest to target_width; then the highest
    refresh rate.
    """
    best_bpp = max((m.bpp for m in modes), default=0)
    cands = [m for m in modes if m.bpp == best_bpp and m.width >= 1024 and m.height >= 700
             and m.width >= m.height]
    if not cands:
        return None

    def score(m: Mode):
        shape = abs(math.log((m.width / m.height) / aspect))
        size = abs(math.log(m.width / target_width))
        return (round(shape * 4 + size, 3), -m.freq)

    return min(cands, key=score)


def normalize_monitors(mons: list[dict]) -> list[dict]:
    """Shift monitor rects so the virtual desktop's top-left is (0, 0), which is
    where TightVNC's framebuffer starts. Primary first, then left to right."""
    if not mons:
        return []
    x0 = min(m["x"] for m in mons)
    y0 = min(m["y"] for m in mons)
    out = [{**m, "x": m["x"] - x0, "y": m["y"] - y0, "ax": m["x"], "ay": m["y"]} for m in mons]
    return sorted(out, key=lambda m: (not m["primary"], m["x"], m["y"]))


# ---------------------------------------------------------------------------
# Windows API
# ---------------------------------------------------------------------------

class DEVMODEW(ctypes.Structure):
    # Names are UTF-16 arrays (not c_wchar) so the layout is the same on every
    # platform and can be unit tested: sizeof must be 220 bytes.
    _fields_ = [
        ("dmDeviceName", ctypes.c_uint16 * 32),
        ("dmSpecVersion", ctypes.c_uint16),
        ("dmDriverVersion", ctypes.c_uint16),
        ("dmSize", ctypes.c_uint16),
        ("dmDriverExtra", ctypes.c_uint16),
        ("dmFields", ctypes.c_uint32),
        ("dmUnion1", ctypes.c_int16 * 8),       # printer fields / display position
        ("dmColor", ctypes.c_int16),
        ("dmDuplex", ctypes.c_int16),
        ("dmYResolution", ctypes.c_int16),
        ("dmTTOption", ctypes.c_int16),
        ("dmCollate", ctypes.c_int16),
        ("dmFormName", ctypes.c_uint16 * 32),
        ("dmLogPixels", ctypes.c_uint16),
        ("dmBitsPerPel", ctypes.c_uint32),
        ("dmPelsWidth", ctypes.c_uint32),
        ("dmPelsHeight", ctypes.c_uint32),
        ("dmDisplayFlags", ctypes.c_uint32),
        ("dmDisplayFrequency", ctypes.c_uint32),
        ("dmICMMethod", ctypes.c_uint32),
        ("dmICMIntent", ctypes.c_uint32),
        ("dmMediaType", ctypes.c_uint32),
        ("dmDitherType", ctypes.c_uint32),
        ("dmReserved1", ctypes.c_uint32),
        ("dmReserved2", ctypes.c_uint32),
        ("dmPanningWidth", ctypes.c_uint32),
        ("dmPanningHeight", ctypes.c_uint32),
    ]


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_int32), ("top", ctypes.c_int32),
                ("right", ctypes.c_int32), ("bottom", ctypes.c_int32)]


class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint32), ("rcMonitor", RECT), ("rcWork", RECT),
                ("dwFlags", ctypes.c_uint32), ("szDevice", ctypes.c_uint16 * 32)]


ENUM_CURRENT_SETTINGS = 0xFFFFFFFF
DM_BITSPERPEL = 0x00040000
DM_PELSWIDTH = 0x00080000
DM_PELSHEIGHT = 0x00100000
DM_DISPLAYFREQUENCY = 0x00400000
DISP_CHANGE_SUCCESSFUL = 0
MONITORINFOF_PRIMARY = 1


def _wstr(arr) -> str:
    return "".join(chr(c) for c in arr).split("\0", 1)[0]


class WindowsDisplay:
    def __init__(self):
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.user32.EnumDisplaySettingsW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.POINTER(DEVMODEW)]
        self.user32.ChangeDisplaySettingsExW.argtypes = [
            ctypes.c_wchar_p, ctypes.POINTER(DEVMODEW), ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
        self.user32.GetMonitorInfoW.argtypes = [ctypes.c_void_p, ctypes.POINTER(MONITORINFOEXW)]

    def _dm(self) -> DEVMODEW:
        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(DEVMODEW)
        return dm

    def monitors(self) -> list[dict]:
        found = []
        proc_t = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p,
                                    ctypes.POINTER(RECT), ctypes.c_void_p)

        def cb(hmon, hdc, rect, data):
            mi = MONITORINFOEXW()
            mi.cbSize = ctypes.sizeof(MONITORINFOEXW)
            if self.user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                r = mi.rcMonitor
                found.append({"device": _wstr(mi.szDevice), "x": r.left, "y": r.top,
                              "w": r.right - r.left, "h": r.bottom - r.top,
                              "primary": bool(mi.dwFlags & MONITORINFOF_PRIMARY)})
            return 1

        self.user32.EnumDisplayMonitors(None, None, proc_t(cb), None)
        return found

    def current(self, device: str | None = None) -> Mode:
        dm = self._dm()
        self.user32.EnumDisplaySettingsW(device, ENUM_CURRENT_SETTINGS, ctypes.byref(dm))
        return Mode(dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency, dm.dmBitsPerPel)

    def modes(self, device: str | None = None) -> list[Mode]:
        out, i = set(), 0
        while True:
            dm = self._dm()
            if not self.user32.EnumDisplaySettingsW(device, i, ctypes.byref(dm)):
                break
            out.add(Mode(dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency, dm.dmBitsPerPel))
            i += 1
        return sorted(out, key=lambda m: (m.width, m.height, m.freq))

    def apply(self, m: Mode, device: str | None = None) -> bool:
        dm = self._dm()
        dm.dmPelsWidth, dm.dmPelsHeight = m.width, m.height
        dm.dmDisplayFrequency, dm.dmBitsPerPel = m.freq, m.bpp
        dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_BITSPERPEL
        r = self.user32.ChangeDisplaySettingsExW(device, ctypes.byref(dm), None, 0, None)
        if r != DISP_CHANGE_SUCCESSFUL:
            log.warning("Windows refused display mode %s on %s (code %s)", m, device or "primary", r)
            return False
        return True


def _make_backend():
    if sys.platform != "win32":
        return None
    try:
        return WindowsDisplay()
    except OSError as e:
        log.warning("Display control unavailable: %s", e)
        return None


# ---------------------------------------------------------------------------
# Session-aware manager
# ---------------------------------------------------------------------------

class DisplayManager:
    """Changes resolutions for connected iPads and restores them afterwards."""

    RESTORE_DELAY = 20.0  # seconds; survives quick reconnects without flicker

    def __init__(self, enabled: bool = True, backend=None, state_file: Path | None = None):
        self.enabled = enabled
        self.backend = backend if backend is not None else _make_backend()
        # Remembers the original modes on disk, so closing the bridge window
        # abruptly (no clean exit) still gets the resolution back next start.
        self.state_file = state_file or Path(__file__).resolve().parent / ".display-original.json"
        self.originals: dict[str, Mode] = {}  # device ("" = primary) -> mode
        self.sessions = 0
        self._restore_task: asyncio.Task | None = None
        if self.enabled and self.backend is not None:
            self._recover()
        atexit.register(self.restore)

    @property
    def available(self) -> bool:
        return self.enabled and self.backend is not None

    def monitors(self) -> list[dict]:
        if self.backend is None or not hasattr(self.backend, "monitors"):
            return []
        try:
            return normalize_monitors(self.backend.monitors())
        except OSError as e:
            log.warning("Could not list monitors: %s", e)
            return []

    def _save(self):
        try:
            if self.originals:
                self.state_file.write_text(json.dumps({d: asdict(m) for d, m in self.originals.items()}))
            else:
                self.state_file.unlink(missing_ok=True)
        except OSError:
            pass

    def _recover(self):
        try:
            data = json.loads(self.state_file.read_text())
            saved = {d: Mode(**m) for d, m in data.items()}
        except (OSError, ValueError, TypeError, AttributeError):
            return
        log.info("restoring resolutions left over from last time: %s",
                 ", ".join(f"{d or 'primary'} {m}" for d, m in saved.items()))
        self.originals = saved
        self.restore()

    def request(self, width: float, height: float, scale: float, device: str | None = None) -> dict:
        if not self.enabled:
            return {"ok": False, "reason": "disabled on the PC (--no-resize)"}
        if self.backend is None:
            return {"ok": False, "reason": "only supported when the bridge runs on Windows"}
        if width <= 0 or height <= 0:
            return {"ok": False, "reason": "bad size"}
        self._cancel_restore()
        dev = device or None
        cur = self.backend.current(dev)
        mode = pick_mode(self.backend.modes(dev), width / height, width * max(0.5, min(scale, 4.0)))
        if mode is None:
            return {"ok": False, "reason": "no usable display modes"}
        if (mode.width, mode.height) == (cur.width, cur.height):
            return {"ok": True, "mode": str(cur), "changed": False}
        key = device or ""
        if key not in self.originals:
            self.originals[key] = cur
            self._save()
        if not self.backend.apply(mode, dev):
            return {"ok": False, "reason": f"Windows refused {mode}"}
        log.info("%s set to %s for the iPad (was %s)", device or "display", mode, self.originals[key])
        return {"ok": True, "mode": str(mode), "changed": True}

    def session_started(self):
        self.sessions += 1
        self._cancel_restore()

    def session_ended(self):
        self.sessions = max(0, self.sessions - 1)
        if self.sessions == 0 and self.originals:
            self._cancel_restore()
            try:
                self._restore_task = asyncio.get_running_loop().create_task(self._restore_later())
            except RuntimeError:
                self.restore()

    async def _restore_later(self):
        await asyncio.sleep(self.RESTORE_DELAY)
        if self.sessions == 0:
            self.restore()

    def _cancel_restore(self):
        if self._restore_task and not self._restore_task.done():
            self._restore_task.cancel()
        self._restore_task = None

    def restore(self):
        if self.backend is None:
            return
        for key, mode in list(self.originals.items()):
            if self.backend.apply(mode, key or None):
                log.info("%s restored to %s", key or "display", mode)
        self.originals.clear()
        self._save()
