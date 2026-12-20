"""Small Windows helpers: is the PC locked, and move an app's window to a monitor."""

from __future__ import annotations

import ctypes
import logging
import sys

log = logging.getLogger("cadpad")


def is_locked() -> bool:
    """True while the Windows lock / sign-in screen is showing."""
    if sys.platform != "win32":
        return False
    u = ctypes.WinDLL("user32", use_last_error=True)
    u.OpenInputDesktop.restype = ctypes.c_void_p
    u.OpenInputDesktop.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    u.GetUserObjectInformationW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p,
                                            ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
    u.CloseDesktop.argtypes = [ctypes.c_void_p]
    h = u.OpenInputDesktop(0, 0, 0x0001)  # DESKTOP_READOBJECTS
    if not h:
        return True  # the secure (Winlogon) desktop refuses us: locked
    try:
        buf = ctypes.create_unicode_buffer(64)
        need = ctypes.c_uint32(0)
        if not u.GetUserObjectInformationW(h, 2, buf, ctypes.sizeof(buf), ctypes.byref(need)):
            return False
        return buf.value.lower() != "default"
    finally:
        u.CloseDesktop(h)


def move_app_to(rect: dict, exe: str = "sldworks.exe") -> str:
    """Move the biggest window of `exe` (or, if it isn't running, the
    foreground window) onto the monitor `rect` {x, y, w, h} and maximize it.
    Returns the title of the window moved, or '' if none."""
    if sys.platform != "win32":
        return ""
    u = ctypes.WinDLL("user32", use_last_error=True)
    k = ctypes.WinDLL("kernel32", use_last_error=True)

    class RECT(ctypes.Structure):
        _fields_ = [("l", ctypes.c_int32), ("t", ctypes.c_int32), ("r", ctypes.c_int32), ("b", ctypes.c_int32)]

    k.OpenProcess.restype = ctypes.c_void_p
    k.QueryFullProcessImageNameW.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_wchar_p,
                                             ctypes.POINTER(ctypes.c_uint32)]
    k.CloseHandle.argtypes = [ctypes.c_void_p]
    u.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    u.GetWindowRect.argtypes = [ctypes.c_void_p, ctypes.POINTER(RECT)]
    u.IsWindowVisible.argtypes = [ctypes.c_void_p]
    u.GetWindow.restype = ctypes.c_void_p
    u.GetWindow.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    u.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    u.GetForegroundWindow.restype = ctypes.c_void_p
    u.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
    u.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                               ctypes.c_int, ctypes.c_int, ctypes.c_uint32]
    u.SetForegroundWindow.argtypes = [ctypes.c_void_p]

    def image(hwnd) -> str:
        pid = ctypes.c_uint32(0)
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        hp = k.OpenProcess(0x1000, 0, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not hp:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            n = ctypes.c_uint32(len(buf))
            return buf.value.rsplit("\\", 1)[-1].lower() if k.QueryFullProcessImageNameW(hp, 0, buf, ctypes.byref(n)) else ""
        finally:
            k.CloseHandle(hp)

    best = [None, 0]
    proc_t = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)

    def cb(hwnd, _):
        if not u.IsWindowVisible(hwnd) or u.GetWindow(hwnd, 4):  # GW_OWNER: skip dialogs
            return 1
        if image(hwnd) != exe.lower():
            return 1
        r = RECT()
        u.GetWindowRect(hwnd, ctypes.byref(r))
        area = (r.r - r.l) * (r.b - r.t)
        if area > best[1]:
            best[0], best[1] = hwnd, area
        return 1

    u.EnumWindows(proc_t(cb), None)
    hwnd = best[0] or u.GetForegroundWindow()
    if not hwnd:
        return ""
    u.ShowWindow(hwnd, 9)  # SW_RESTORE, so it can be moved
    u.SetWindowPos(hwnd, None, rect["x"] + 40, rect["y"] + 40,
                   max(400, rect["w"] - 80), max(300, rect["h"] - 80), 0x0004 | 0x0040)
    u.ShowWindow(hwnd, 3)  # SW_MAXIMIZE on its new monitor
    u.SetForegroundWindow(hwnd)
    title = ctypes.create_unicode_buffer(256)
    u.GetWindowTextW(hwnd, title, 256)
    log.info("moved '%s' to the monitor at %s,%s", title.value, rect["x"], rect["y"])
    return title.value or "window"


# ---------------------------------------------------------------------------
# Remote Desktop: VNC only sees the PC's own screen (the "console"). After an
# RDP session, Windows leaves the desktop in that session, not on the console,
# so VNC shows the sign-in screen or stalls.
# ---------------------------------------------------------------------------

def session_state() -> str:
    """'console' (on the PC's own screen), 'remote' (in use over Remote
    Desktop), 'disconnected' (left over from Remote Desktop) or 'unknown'."""
    if sys.platform != "win32":
        return "console"
    try:
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        u = ctypes.WinDLL("user32", use_last_error=True)
        sid = ctypes.c_uint32(0)
        if not k.ProcessIdToSessionId(k.GetCurrentProcessId(), ctypes.byref(sid)):
            return "unknown"
        if sid.value == k.WTSGetActiveConsoleSessionId():
            return "console"
        return "remote" if u.GetSystemMetrics(0x1000) else "disconnected"  # SM_REMOTESESSION
    except (OSError, AttributeError):
        return "unknown"


def _run(cmd: list[str], timeout: float = 30) -> tuple[bool, str]:
    import subprocess
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return r.returncode == 0, (r.stdout + r.stderr).strip()
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)


def move_session_to_console() -> tuple[bool, str]:
    """Put this Windows session back on the PC's own screen, signed in (ends
    a Remote Desktop connection to it). Needs the bridge to run as admin."""
    if sys.platform != "win32":
        return False, "not Windows"
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    sid = ctypes.c_uint32(0)
    k.ProcessIdToSessionId(k.GetCurrentProcessId(), ctypes.byref(sid))
    import os
    tscon = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "Sysnative", "tscon.exe")
    if not os.path.exists(tscon):
        tscon = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "tscon.exe")
    return _run([tscon, str(sid.value), "/dest:console"])


VNC_SERVICES = ("tvnserver", "uvnc_service", "vncserver")  # TightVNC, UltraVNC, RealVNC


def restart_vnc_service() -> tuple[bool, str]:
    """Restart the VNC server's Windows service (it can hang after the
    desktop moves between Remote Desktop and the console)."""
    if sys.platform != "win32":
        return False, "not Windows"
    for name in VNC_SERVICES:
        found, _ = _run(["sc", "query", name], timeout=10)
        if found:
            ok, out = _run(["powershell", "-NoProfile", "-Command",
                            f"Restart-Service -Name {name} -Force"], timeout=60)
            return ok, f"{name}: {out or 'restarted'}"
    return False, "no VNC service found"


def rdp_client_ip() -> str | None:
    """IPv4 address of the device connected to this session over Remote
    Desktop, or None."""
    if sys.platform != "win32":
        return None
    try:
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        w = ctypes.WinDLL("wtsapi32", use_last_error=True)
        w.WTSQuerySessionInformationW.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                                  ctypes.POINTER(ctypes.c_void_p),
                                                  ctypes.POINTER(ctypes.c_uint32)]
        w.WTSFreeMemory.argtypes = [ctypes.c_void_p]
        sid = ctypes.c_uint32(0)
        k.ProcessIdToSessionId(k.GetCurrentProcessId(), ctypes.byref(sid))
        buf, n = ctypes.c_void_p(), ctypes.c_uint32(0)
        if not w.WTSQuerySessionInformationW(None, sid.value, 14, ctypes.byref(buf), ctypes.byref(n)):
            return None  # 14 = WTSClientAddress
        try:
            raw = ctypes.string_at(buf, min(n.value, 24))
        finally:
            w.WTSFreeMemory(buf)
        family = int.from_bytes(raw[0:4], "little")
        if family != 2:  # AF_INET
            return None
        return ".".join(str(b) for b in raw[6:10])
    except (OSError, AttributeError, ValueError):
        return None
