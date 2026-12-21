"""A virtual monitor sized for the iPad, using the Parsec Virtual Display Driver.

While an iPad is connected the bridge adds a virtual monitor, sets it to a
resolution with the iPad's shape, and the iPad shows only that monitor. When
the iPad leaves, the monitor is removed and Windows moves its windows back.

The driver removes its monitors by itself if the program that created them
stops "pinging" it, so a crashed or closed bridge never leaves a stray
monitor behind.

Driver: Parsec Virtual Display Driver (winget id Parsec.ParsecVDD), installed
once with host/install-virtual-display.ps1. The control interface (device
interface GUID and IOCTL codes) follows the community documentation of the
driver (github.com/nomi-san/parsec-vdd). If anything does not behave as
expected, the bridge logs it and falls back to changing a real monitor's
resolution instead.
"""

from __future__ import annotations

import asyncio
import ctypes
import logging
import math
import subprocess
import sys
import threading
import time

from display import DisplayManager, Mode, pick_mode

log = logging.getLogger("cadpad")

# ---------------------------------------------------------------------------
# Driver interface
# ---------------------------------------------------------------------------

VDD_ADAPTER_GUID = "{00b41627-04c4-429e-a26e-0265cf50c8fa}"
VDD_ADAPTER_NAME = "Parsec Virtual Display Adapter"
IOCTL_ADD = 0x0022E004
IOCTL_REMOVE = 0x0022A008
IOCTL_UPDATE = 0x0022A00C
IOCTL_VERSION = 0x0022E010
PING_INTERVAL = 0.1     # seconds between keep-alive pings
REG_KEY = r"SOFTWARE\Parsec\vdd"
REG_SLOTS = 5           # the driver reads custom resolutions from slots 0..4


def remove_payload(index: int) -> bytes:
    """The REMOVE ioctl takes the display index as a big-endian 16-bit value."""
    return (index & 0xFFFF).to_bytes(2, "big")


def desired_size(width: float, height: float, scale: float) -> tuple[int, int]:
    """Pixel size for a virtual monitor shown in a width x height (CSS px) area.
    Multiples of 8 keep drivers and encoders happy."""
    w = max(1024, min(3840, width * max(0.5, min(scale, 4.0))))
    h = w * height / width
    if h > 2400:
        w, h = w * 2400 / h, 2400
    return int(round(w / 8) * 8), int(round(h / 8) * 8)


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16),
                ("Data3", ctypes.c_uint16), ("Data4", ctypes.c_ubyte * 8)]

    @classmethod
    def parse(cls, s: str) -> "GUID":
        h = s.strip("{}").replace("-", "")
        g = cls(int(h[:8], 16), int(h[8:12], 16), int(h[12:16], 16))
        for i in range(8):
            g.Data4[i] = int(h[16 + 2 * i:18 + 2 * i], 16)
        return g


class SP_DEVICE_INTERFACE_DATA(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint32), ("InterfaceClassGuid", GUID),
                ("Flags", ctypes.c_uint32), ("Reserved", ctypes.c_size_t)]


class OVERLAPPED(ctypes.Structure):
    _fields_ = [("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
                ("Offset", ctypes.c_uint32), ("OffsetHigh", ctypes.c_uint32),
                ("hEvent", ctypes.c_void_p)]


class DriverError(Exception):
    pass


class ParsecVdd:
    """Thin ctypes wrapper around the driver's device interface (Windows only)."""

    def __init__(self):
        if sys.platform != "win32":
            raise DriverError("virtual monitors need Windows")
        self.k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.sapi = ctypes.WinDLL("setupapi", use_last_error=True)
        k, s = self.k32, self.sapi
        s.SetupDiGetClassDevsW.restype = ctypes.c_void_p
        s.SetupDiGetClassDevsW.argtypes = [ctypes.POINTER(GUID), ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_uint32]
        s.SetupDiEnumDeviceInterfaces.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(GUID),
                                                  ctypes.c_uint32, ctypes.POINTER(SP_DEVICE_INTERFACE_DATA)]
        s.SetupDiGetDeviceInterfaceDetailW.argtypes = [ctypes.c_void_p, ctypes.POINTER(SP_DEVICE_INTERFACE_DATA),
                                                       ctypes.c_void_p, ctypes.c_uint32,
                                                       ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
        s.SetupDiDestroyDeviceInfoList.argtypes = [ctypes.c_void_p]
        k.CreateFileW.restype = ctypes.c_void_p
        k.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
                                  ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
        k.CreateEventW.restype = ctypes.c_void_p
        k.CreateEventW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_wchar_p]
        k.DeviceIoControl.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
                                      ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p,
                                      ctypes.POINTER(OVERLAPPED)]
        k.GetOverlappedResultEx.argtypes = [ctypes.c_void_p, ctypes.POINTER(OVERLAPPED),
                                            ctypes.POINTER(ctypes.c_uint32), ctypes.c_uint32, ctypes.c_int]
        k.CloseHandle.argtypes = [ctypes.c_void_p]
        k.CancelIoEx.argtypes = [ctypes.c_void_p, ctypes.POINTER(OVERLAPPED)]
        self.handle = self._open()
        self.lock = threading.Lock()
        self._stuck: list = []

    def _open(self):
        s, k = self.sapi, self.k32
        guid = GUID.parse(VDD_ADAPTER_GUID)
        DIGCF_PRESENT, DIGCF_DEVICEINTERFACE = 0x2, 0x10
        info = s.SetupDiGetClassDevsW(ctypes.byref(guid), None, None, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE)
        if not info or info == ctypes.c_void_p(-1).value:
            raise DriverError("Parsec Virtual Display Driver is not installed")
        try:
            iface = SP_DEVICE_INTERFACE_DATA()
            iface.cbSize = ctypes.sizeof(iface)
            i = 0
            open_error = None
            while s.SetupDiEnumDeviceInterfaces(info, None, ctypes.byref(guid), i, ctypes.byref(iface)):
                i += 1
                need = ctypes.c_uint32(0)
                s.SetupDiGetDeviceInterfaceDetailW(info, ctypes.byref(iface), None, 0, ctypes.byref(need), None)
                if need.value < 8:
                    continue
                buf = ctypes.create_string_buffer(need.value)
                # SP_DEVICE_INTERFACE_DETAIL_DATA_W.cbSize: 8 on 64-bit, 6 on 32-bit
                ctypes.c_uint32.from_buffer(buf).value = 8 if ctypes.sizeof(ctypes.c_void_p) == 8 else 6
                if not s.SetupDiGetDeviceInterfaceDetailW(info, ctypes.byref(iface), buf, need,
                                                          None, None):
                    continue
                path = ctypes.wstring_at(ctypes.addressof(buf) + 4)
                GENERIC_RW = 0x80000000 | 0x40000000
                FLAGS = 0x80 | 0x20000000 | 0x40000000 | 0x80000000  # normal|no-buffering|overlapped|write-through
                h = k.CreateFileW(path, GENERIC_RW, 0x1 | 0x2, None, 3, FLAGS, None)
                if h and h != ctypes.c_void_p(-1).value:
                    return h
                open_error = ctypes.get_last_error()
            if i == 0:
                raise DriverError("no Parsec Virtual Display Adapter found. Check Device Manager > Display "
                                  "adapters: it may be missing, disabled or showing an error")
            hints = {5: "access denied: run start.bat as Administrator, and close any other app that "
                        "controls the virtual display (Parsec, ParsecVDisplay)",
                     32: "in use by another app (Parsec or ParsecVDisplay): close it",
                     2: "the adapter is not running: restart it in Device Manager or reboot"}
            raise DriverError(f"cannot open the Parsec Virtual Display Adapter (Windows error {open_error}"
                              f"{': ' + hints[open_error] if open_error in hints else ''})")
        finally:
            s.SetupDiDestroyDeviceInfoList(info)

    def ioctl(self, code: int, data: bytes = b"", timeout_ms: int = 5000) -> int:
        k = self.k32
        inbuf = (ctypes.c_ubyte * 32)(*data[:32])
        out = ctypes.c_uint32(0)
        ov = OVERLAPPED()
        ov.hEvent = k.CreateEventW(None, 1, 0, None)
        pending = False
        try:
            with self.lock:
                ok = k.DeviceIoControl(self.handle, code, inbuf, 32, ctypes.byref(out), 4, None, ctypes.byref(ov))
                err = ctypes.get_last_error()
                if not ok and err != 997:  # ERROR_IO_PENDING
                    raise DriverError(f"driver call {code:#x} failed (error {err})")
                done = ctypes.c_uint32(0)
                if not k.GetOverlappedResultEx(self.handle, ctypes.byref(ov), ctypes.byref(done), timeout_ms, 0):
                    err = ctypes.get_last_error()
                    k.CancelIoEx(self.handle, ctypes.byref(ov))
                    # The driver may write to `out` and `ov` until the cancel
                    # completes; if it never does, keep them alive for good.
                    if not k.GetOverlappedResultEx(self.handle, ctypes.byref(ov), ctypes.byref(done), 3000, 0) \
                            and ctypes.get_last_error() == 258:  # WAIT_TIMEOUT
                        pending = True
                        self._stuck.append((inbuf, out, ov))
                    raise DriverError(f"driver call {code:#x} timed out (error {err})")
            return out.value
        finally:
            if not pending:
                k.CloseHandle(ov.hEvent)

    def version(self) -> int:
        return self.ioctl(IOCTL_VERSION)

    def update(self):
        self.ioctl(IOCTL_UPDATE, timeout_ms=1000)

    def add(self) -> int:
        idx = self.ioctl(IOCTL_ADD)
        self.update()
        return idx

    def remove(self, index: int):
        self.ioctl(IOCTL_REMOVE, remove_payload(index))
        self.update()

    def close(self):
        if self.handle:
            self.k32.CloseHandle(self.handle)
            self.handle = None


# ---------------------------------------------------------------------------
# Custom resolutions (registry) and driver restart
# ---------------------------------------------------------------------------

class ParsecRegistry:
    """Custom resolution slots under HKLM\\SOFTWARE\\Parsec\\vdd\\0..4.
    Slots CADPad wrote are tagged so user-made slots are never overwritten."""

    def __init__(self):
        import winreg
        self.w = winreg

    def slots(self) -> dict[int, tuple[int, int, int, int]]:
        """slot -> (width, height, hz, cadpad_stamp)"""
        out = {}
        for i in range(REG_SLOTS):
            try:
                with self.w.OpenKey(self.w.HKEY_LOCAL_MACHINE, f"{REG_KEY}\\{i}") as key:
                    vals = []
                    for name in ("width", "height", "hz"):
                        vals.append(int(self.w.QueryValueEx(key, name)[0]))
                    try:
                        stamp = int(self.w.QueryValueEx(key, "cadpad")[0])
                    except OSError:
                        stamp = 0
                    out[i] = (*vals, stamp)
            except OSError:
                continue
        return out

    def write(self, slot: int, width: int, height: int, hz: int = 60):
        with self.w.CreateKeyEx(self.w.HKEY_LOCAL_MACHINE, f"{REG_KEY}\\{slot}", 0,
                                self.w.KEY_SET_VALUE) as key:
            for name, v in (("width", width), ("height", height), ("hz", hz),
                            ("cadpad", int(time.time()))):
                self.w.SetValueEx(key, name, 0, self.w.REG_DWORD, v)


def ensure_custom_mode(reg, width: int, height: int) -> bool:
    """Make sure width x height is a custom mode. Returns True if the registry
    changed (the driver must be restarted to see it)."""
    slots = reg.slots()
    if any(s[0] == width and s[1] == height for s in slots.values()):
        return False
    free = [i for i in range(REG_SLOTS) if i not in slots]
    ours = sorted((s[3], i) for i, s in slots.items() if s[3])
    if free:
        slot = free[0]
    elif ours:
        slot = ours[0][1]  # replace the oldest slot CADPad wrote
    else:
        log.info("all 5 custom resolution slots are in use; using the driver's built-in modes")
        return False
    reg.write(slot, width, height)
    log.info("added custom resolution %dx%d (slot %d)", width, height, slot)
    return True


def restart_driver() -> bool:
    """Restart the virtual display adapter so it reloads custom resolutions."""
    ps = (f"$d = Get-PnpDevice -PresentOnly | Where-Object FriendlyName -like '{VDD_ADAPTER_NAME}*'; "
          "foreach ($x in $d) { pnputil /restart-device \"$($x.InstanceId)\" | Out-Null }; "
          "if ($d) { exit 0 } else { exit 3 }")
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
                           capture_output=True, timeout=60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        ok = r.returncode == 0
        if not ok:
            log.warning("could not restart the virtual display driver (code %s)", r.returncode)
        return ok
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("could not restart the virtual display driver: %s", e)
        return False


# ---------------------------------------------------------------------------
# Manager
# ---------------------------------------------------------------------------

class VirtualMonitorManager:
    """Owns at most one virtual monitor for connected iPads."""

    REMOVE_DELAY = 20.0  # seconds after the last iPad leaves

    def __init__(self, display: DisplayManager, enabled: bool = True,
                 driver_factory=ParsecVdd, registry_factory=ParsecRegistry,
                 restarter=restart_driver):
        self.display = display
        self.enabled = enabled and display.backend is not None
        self.driver_factory = driver_factory
        self.registry_factory = registry_factory
        self.restarter = restarter
        self.driver = None
        self.index: int | None = None
        self.device: str | None = None
        self.sessions = 0
        self.lock = asyncio.Lock()
        self._stop = threading.Event()
        self._pinger: threading.Thread | None = None
        self._remove_task: asyncio.Task | None = None
        self.last_error = ""
        self._probed: bool | None = None
        self._probed_at = 0.0

    # -- availability --------------------------------------------------------

    def available(self) -> bool:
        """Is the driver there? Checked again every 15 s while it isn't: it
        can't be reached while Windows is in Remote Desktop, for example."""
        if not self.enabled:
            return False
        if self._probed or (self._probed is False and time.monotonic() - self._probed_at < 15):
            return bool(self._probed)
        was = self._probed
        self._probed_at = time.monotonic()
        try:
            d = self.driver_factory()
            log.info("Parsec Virtual Display Driver found (version %s)", d.version())
            d.close()
            self._probed = True
        except (DriverError, OSError) as e:
            if was is None:
                log.info("virtual monitor unavailable for now: %s", e)
            self._probed = False
        return self._probed

    # -- keep-alive ----------------------------------------------------------

    def _ping_loop(self):
        # The driver unplugs the monitor if these stop, so keep trying through
        # a slow call (Windows can hold one up while it changes modes).
        failing = False
        while not self._stop.wait(PING_INTERVAL):
            driver = self.driver
            if driver is None:
                return
            try:
                driver.update()
                if failing:
                    log.info("virtual monitor keep-alive working again")
                failing = False
            except (DriverError, OSError) as e:
                if not failing:
                    log.warning("virtual monitor keep-alive failed: %s (retrying)", e)
                failing = True

    def _start_pinging(self):
        if self._pinger and self._pinger.is_alive():
            return
        self._stop.clear()
        self._pinger = threading.Thread(target=self._ping_loop, name="vdd-ping", daemon=True)
        self._pinger.start()

    def _stop_pinging(self):
        self._stop.set()
        if self._pinger:
            self._pinger.join(timeout=1)
        self._pinger = None

    # -- blocking work (runs in a thread) -------------------------------------

    def _devices(self) -> dict[str, dict]:
        return {m["device"]: m for m in self.display.monitors()}

    def _add(self, timeout: float = 8.0) -> str:
        before = set(self._devices())
        if self.driver is None:
            self.driver = self.driver_factory()
        self.index = self.driver.add()
        self._start_pinging()
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            new = set(self._devices()) - before
            if new:
                return sorted(new)[0]
            time.sleep(0.25)
        raise DriverError("the virtual monitor did not appear")

    def _remove(self):
        if self.driver is not None and self.index is not None:
            try:
                self.driver.remove(self.index)
            except (DriverError, OSError) as e:
                log.warning("removing the virtual monitor failed: %s", e)
        self.index = None
        self.device = None
        self._stop_pinging()
        if self.driver is not None:
            self.driver.close()
            self.driver = None

    def _set_mode(self, device: str, w: int, h: int) -> Mode | None:
        backend = self.display.backend
        mode = pick_mode(backend.modes(device), w / h, w)
        if mode and backend.apply(mode, device):
            return mode
        return None

    def _ensure(self, width: float, height: float, scale: float) -> dict:
        w, h = desired_size(width, height, scale)
        try:
            reg = self.registry_factory()
            changed = ensure_custom_mode(reg, w, h)
        except (OSError, ImportError) as e:
            log.info("cannot set custom resolutions (%s); using built-in modes", e)
            changed = False

        if changed:
            # The driver only reads custom modes when it starts.
            if self.device:
                self._remove()
            elif self.driver is not None:
                self.driver.close()
                self.driver = None
            self.restarter()
            time.sleep(1.5)

        if self.device is not None and self.device not in self._devices():
            log.warning("virtual monitor %s disappeared; adding it again", self.device)
            self._remove()

        created = False
        if self.device is None:
            self.device = self._add()
            created = True
            log.info("virtual monitor %s added for the iPad", self.device)

        mode = self._set_mode(self.device, w, h)
        if mode is None:
            raise DriverError("could not set a resolution on the virtual monitor")
        exact = (mode.width, mode.height) == (w, h)
        if not exact:
            off = abs(math.log((mode.width / mode.height) / (w / h)))
            log.info("virtual monitor at %s (wanted %dx%d%s)", mode, w, h,
                     "" if off < 0.05 else "; custom resolution not available")
        else:
            log.info("virtual monitor at %s", mode)
        return {"ok": True, "virtual": True, "device": self.device, "mode": str(mode),
                "changed": True, "created": created}

    # -- async API used by the bridge -----------------------------------------

    async def ensure(self, width: float, height: float, scale: float) -> dict:
        self._cancel_remove()
        async with self.lock:
            try:
                return await asyncio.to_thread(self._ensure, width, height, scale)
            except (DriverError, OSError) as e:
                self.last_error = str(e)
                log.warning("virtual monitor failed: %s", e)
                await asyncio.to_thread(self._remove)
                return {"ok": False, "virtual": True, "reason": str(e)}

    def session_started(self):
        self.sessions += 1
        self._cancel_remove()

    def session_ended(self):
        self.sessions = max(0, self.sessions - 1)
        if self.sessions == 0 and self.device:
            self._cancel_remove()
            try:
                self._remove_task = asyncio.get_running_loop().create_task(self._remove_later())
            except RuntimeError:
                self._remove()

    async def _remove_later(self):
        await asyncio.sleep(self.REMOVE_DELAY)
        if self.sessions == 0:
            async with self.lock:
                await asyncio.to_thread(self._remove)
                log.info("virtual monitor removed")

    def _cancel_remove(self):
        if self._remove_task and not self._remove_task.done():
            self._remove_task.cancel()
        self._remove_task = None

    def shutdown(self):
        self._remove()
