"""Match the Windows display resolution to the iPad while CADPad is connected.

TightVNC shares the desktop at whatever resolution Windows is using, so the
bridge changes the primary display's mode itself (ChangeDisplaySettingsEx)
and puts the original mode back when the last iPad disconnects or the bridge
stops. The change is not saved to the registry, so a reboot also restores it.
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


ENUM_CURRENT_SETTINGS = 0xFFFFFFFF
DM_BITSPERPEL = 0x00040000
DM_PELSWIDTH = 0x00080000
DM_PELSHEIGHT = 0x00100000
DM_DISPLAYFREQUENCY = 0x00400000
DISP_CHANGE_SUCCESSFUL = 0
DISP_CHANGE_RESTART = 1
CDS_UPDATEREGISTRY = 0x1  # not used: changes stay temporary on purpose


class WindowsDisplay:
    def __init__(self):
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.user32.EnumDisplaySettingsW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.POINTER(DEVMODEW)]
        self.user32.ChangeDisplaySettingsExW.argtypes = [
            ctypes.c_wchar_p, ctypes.POINTER(DEVMODEW), ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
        # Per-monitor DPI awareness so we see real pixels, not scaled ones.
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except (AttributeError, OSError):
            pass

    def _dm(self) -> DEVMODEW:
        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(DEVMODEW)
        return dm

    def current(self) -> Mode:
        dm = self._dm()
        self.user32.EnumDisplaySettingsW(None, ENUM_CURRENT_SETTINGS, ctypes.byref(dm))
        return Mode(dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency, dm.dmBitsPerPel)

    def modes(self) -> list[Mode]:
        out, i = set(), 0
        while True:
            dm = self._dm()
            if not self.user32.EnumDisplaySettingsW(None, i, ctypes.byref(dm)):
                break
            out.add(Mode(dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency, dm.dmBitsPerPel))
            i += 1
        return sorted(out, key=lambda m: (m.width, m.height, m.freq))

    def apply(self, m: Mode) -> bool:
        dm = self._dm()
        dm.dmPelsWidth, dm.dmPelsHeight = m.width, m.height
        dm.dmDisplayFrequency, dm.dmBitsPerPel = m.freq, m.bpp
        dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_BITSPERPEL
        r = self.user32.ChangeDisplaySettingsExW(None, ctypes.byref(dm), None, 0, None)
        if r != DISP_CHANGE_SUCCESSFUL:
            log.warning("Windows refused display mode %s (code %s)", m, r)
            return False
        return True


# ---------------------------------------------------------------------------
# Session-aware manager
# ---------------------------------------------------------------------------

class DisplayManager:
    """Changes the resolution for connected iPads and restores it afterwards."""

    RESTORE_DELAY = 20.0  # seconds; survives quick reconnects without flicker

    def __init__(self, enabled: bool = True, backend=None, state_file: Path | None = None):
        self.enabled = enabled
        # Remembers the original mode on disk, so closing the bridge window
        # abruptly (no clean exit) still gets the resolution back next start.
        self.state_file = state_file or Path(__file__).resolve().parent / ".display-original.json"
        self.backend = backend
        if enabled and backend is None and sys.platform == "win32":
            try:
                self.backend = WindowsDisplay()
            except OSError as e:
                log.warning("Display control unavailable: %s", e)
        self.original: Mode | None = None
        self.sessions = 0
        self._restore_task: asyncio.Task | None = None
        if self.backend is not None:
            self._recover()
        atexit.register(self.restore)

    def _recover(self):
        try:
            saved = Mode(**json.loads(self.state_file.read_text()))
        except (OSError, ValueError, TypeError):
            return
        log.info("restoring the resolution left over from last time: %s", saved)
        self.original = saved
        self.restore()

    @property
    def available(self) -> bool:
        return self.enabled and self.backend is not None

    def request(self, width: float, height: float, scale: float) -> dict:
        if not self.enabled:
            return {"ok": False, "reason": "disabled on the PC (--no-resize)"}
        if self.backend is None:
            return {"ok": False, "reason": "only supported when the bridge runs on Windows"}
        if width <= 0 or height <= 0:
            return {"ok": False, "reason": "bad size"}
        self._cancel_restore()
        cur = self.backend.current()
        mode = pick_mode(self.backend.modes(), width / height, width * max(0.5, min(scale, 4.0)))
        if mode is None:
            return {"ok": False, "reason": "no usable display modes"}
        if (mode.width, mode.height) == (cur.width, cur.height):
            return {"ok": True, "mode": str(cur), "changed": False}
        if self.original is None:
            self.original = cur
            try:
                self.state_file.write_text(json.dumps(asdict(cur)))
            except OSError:
                pass
        if not self.backend.apply(mode):
            return {"ok": False, "reason": f"Windows refused {mode}"}
        log.info("display set to %s for the iPad (was %s)", mode, self.original)
        return {"ok": True, "mode": str(mode), "changed": True}

    def session_started(self):
        self.sessions += 1
        self._cancel_restore()

    def session_ended(self):
        self.sessions = max(0, self.sessions - 1)
        if self.sessions == 0 and self.original is not None:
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
        if self.original is not None and self.backend is not None:
            if self.backend.apply(self.original):
                log.info("display restored to %s", self.original)
            self.original = None
            try:
                self.state_file.unlink()
            except OSError:
                pass
