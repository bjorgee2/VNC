"""CADPad bridge: serves the iPad web client and relays its WebSocket to a VNC server.

Runs on the SolidWorks PC next to a normal VNC server (TightVNC, UltraVNC,
TigerVNC...). The iPad opens http://<pc>:6080 and everything goes through
this one port:

    iPad Safari --HTTP/WebSocket--> cadpad_bridge (port 6080) --TCP--> VNC server (127.0.0.1:5900)

Only private-network clients (LAN, Tailscale, localhost) are allowed by default.
"""

from __future__ import annotations

import argparse
import asyncio
import atexit
import ctypes
import ipaddress
import logging
import logging.handlers
import queue
import socket
import ssl
import sys
import time
from pathlib import Path

from aiohttp import WSMsgType, web

from display import DisplayManager
from virtual_display import VirtualMonitorManager
from vnc_share import VncShare
import windows_util

log = logging.getLogger("cadpad")

DEFAULT_ALLOW = [
    "127.0.0.0/8", "::1/128",
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",   # home / office LAN
    "100.64.0.0/10", "fd7a:115c:a1e0::/48",             # Tailscale
    "fe80::/10", "fc00::/7",
]

TARGET = web.AppKey("target", tuple)
CLIENT = web.AppKey("client_dir", Path)
ALLOW = web.AppKey("allow", object)
STATUS = web.AppKey("status", dict)
DISPLAY = web.AppKey("display", DisplayManager)
VIRTUAL = web.AppKey("virtual", VirtualMonitorManager)
FIXES = web.AppKey("fixes", dict)
SHARE = web.AppKey("share", VncShare)
CHOICE = web.AppKey("choice", dict)   # which monitor the iPad wants: "auto", "all" or a device   # automatic repairs: enabled + when last done

# TightVNC sometimes sends its greeting and then hangs (typically after the
# desktop moved to or from Remote Desktop). Restart it when that happens.
STALL_SECONDS = 8
RESTART_EVERY = 90

LOOPBACK_HINT = (
    "The VNC server accepted the connection and closed it immediately. "
    "TightVNC does this when loopback connections are not allowed: open "
    "TightVNC Service Configuration > Access Control and tick "
    "'Allow loopback connections', then Apply."
)

HERE = Path(__file__).resolve().parent


def find_client_dir() -> Path | None:
    """Locate the web app: works with the repo layout (host/ next to client/)
    and with everything copied flat into one folder."""
    for d in (HERE.parent / "client", HERE / "client", Path.cwd() / "client", HERE):
        if (d / "index.html").is_file() and (d / "js" / "app.js").is_file():
            return d
    return None


CLIENT_DIR = find_client_dir() or HERE.parent / "client"


def parse_target(s: str) -> tuple[str, int]:
    host, _, port = s.rpartition(":")
    if not host:
        return s, 5900
    return host.strip("[]"), int(port)


@web.middleware
async def allowlist_mw(request: web.Request, handler):
    nets = request.app[ALLOW]
    if nets is not None:
        peer = request.remote or ""
        try:
            ip = ipaddress.ip_address(peer.split("%")[0])
            if ip.version == 6 and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            ok = any(ip in n for n in nets)
        except ValueError:
            ok = False
        if not ok:
            log.warning("refused connection from %s (not in --allow list)", peer)
            raise web.HTTPForbidden(text="Address not allowed\n")
    return await handler(request)


@web.middleware
async def no_cache_mw(request: web.Request, handler):
    resp = await handler(request)
    # The client is small; always fetch fresh copies so updates show up.
    if isinstance(resp, web.StreamResponse) and not isinstance(resp, web.WebSocketResponse):
        resp.headers.setdefault("Cache-Control", "no-cache")
    return resp


async def websockify(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(protocols=("binary",), max_msg_size=0, compress=False, heartbeat=20)
    await ws.prepare(request)
    host, port = request.app[TARGET]
    peer = request.remote
    await fix_session(request.app)
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=5)
    except (OSError, asyncio.TimeoutError) as e:
        msg = (f"Cannot reach the VNC server at {host}:{port} ({e}). "
               "Is TightVNC running, and on that port?")
        log.error(msg)
        # Right after we restarted it, the VNC server is expected to be away.
        restarting = time.monotonic() - request.app[FIXES].get("vnc", -1e9) < 60
        request.app[STATUS].update(error=msg, transient=restarting, time=time.time())
        await ws.close(code=1011, message=b"VNC server unreachable")
        return ws

    sock = writer.get_extra_info("socket")
    if sock is not None:
        # Pointer events are tiny; send them right away.
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    log.info("session start %s -> %s:%s", peer, host, port)
    request.app[DISPLAY].session_started()
    request.app[VIRTUAL].session_started()
    request.app[SHARE].sessions += 1
    await update_share(request.app)

    status = request.app[STATUS]
    received = 0
    sent = 0
    head = bytearray()   # first bytes from the VNC server, for diagnostics
    started = time.monotonic()

    async def vnc_to_ws():
        nonlocal received
        try:
            while True:
                data = await reader.read(256 * 1024)
                if not data:
                    break
                received += len(data)
                if len(head) < 512:
                    head.extend(data[:512 - len(head)])
                if received > 4096 and status.get("error"):
                    status.pop("error", None)  # pictures are flowing: we are connected
                    status.pop("transient", None)
                await ws.send_bytes(data)
        except (ConnectionResetError, OSError):
            pass
        finally:
            if received == 0 and not ws.closed:
                log.error(LOOPBACK_HINT)
                status.update(error=LOOPBACK_HINT, transient=False, time=time.time())
            await ws.close()

    async def watch_for_stall():
        await asyncio.sleep(STALL_SECONDS)
        if received == 12 and head.startswith(b"RFB ") and sent >= 12:
            log.warning("the VNC server stopped answering after its greeting")
            if windows_util.session_state() == "remote":
                log.warning("that's because Windows is in Remote Desktop; the iPad can bring it back")
            else:
                await restart_vnc(request.app)
            await ws.close(code=1011, message=b"VNC server stalled")

    pump = asyncio.create_task(vnc_to_ws())
    watchdog = asyncio.create_task(watch_for_stall())
    try:
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                sent += len(msg.data)
                writer.write(msg.data)
                await writer.drain()
            elif msg.type == WSMsgType.TEXT:
                sent += len(msg.data)
                writer.write(msg.data.encode("latin-1"))
                await writer.drain()
            elif msg.type == WSMsgType.ERROR:
                break
    except (ConnectionResetError, OSError):
        pass
    finally:
        pump.cancel()
        watchdog.cancel()
        writer.close()
        try:
            await writer.wait_closed()
        except OSError:
            pass
        request.app[SHARE].sessions = max(0, request.app[SHARE].sessions - 1)
        if request.app[SHARE].sessions == 0:
            asyncio.get_running_loop().create_task(share_whole_desktop_later(request.app))
        request.app[DISPLAY].session_ended()
        request.app[VIRTUAL].session_ended()
        log.info("session end %s (%d bytes from VNC in %.1fs)", peer, received,
                 time.monotonic() - started)
        if 0 < received < 512:
            # Short session: show what the server said (version, security
            # types, failure reason...) so problems can be diagnosed.
            log.warning("VNC server sent only: %s", describe(bytes(head)))
    return ws


async def restart_vnc(app: web.Application, force: bool = False) -> None:
    fixes = app[FIXES]
    if not fixes.get("enabled") or (not force and time.monotonic() - fixes.get("vnc", -1e9) < RESTART_EVERY):
        return
    fixes["vnc"] = time.monotonic()
    log.warning("restarting the VNC server's service...")
    app[STATUS].update(error="The VNC server stopped answering; restarting it",
                       transient=True, time=time.time())
    ok, out = await asyncio.to_thread(windows_util.restart_vnc_service)
    (log.info if ok else log.warning)("VNC service restart %s: %s", "done" if ok else "failed", out)
    if ok:
        await asyncio.sleep(3)   # let it start listening before the iPad retries


async def fix_session(app: web.Application) -> None:
    """A Windows session in Remote Desktop is invisible to VNC: when the iPad
    connects, put it back on the PC's own screen (still signed in)."""
    if not app[FIXES].get("enabled"):
        return
    state = windows_util.session_state()
    if state == "remote":
        log.warning("Windows is in Remote Desktop (from %s); taking it back for the iPad",
                    windows_util.rdp_client_ip() or "unknown address")
        await move_to_console(app)
    elif state == "disconnected":
        log.warning("Windows is in a closed Remote Desktop session; taking it back for the iPad")
        await move_to_console(app)


async def move_to_console(app: web.Application) -> tuple[bool, str]:
    ok, out = await asyncio.to_thread(windows_util.move_session_to_console)
    (log.info if ok else log.warning)("move to the PC's screen %s %s", "done" if ok else "failed:", out)
    if ok:
        await asyncio.sleep(2)
        # TightVNC tends to hang after the desktop changes session.
        await restart_vnc(app, force=True)
        if windows_util.session_state() == "remote":
            log.warning("Remote Desktop took Windows back right away: close the Remote Desktop "
                        "app (or its session) on the other device")
    return ok, out


async def console_handler(request: web.Request) -> web.Response:
    """Move Windows from Remote Desktop back to the PC's screen (the iPad asks)."""
    log.info("iPad asks to move Windows back from Remote Desktop")
    ok, out = await move_to_console(request.app)
    return web.json_response({"ok": ok, "reason": "" if ok else out})


class RecentLog(logging.Handler):
    """The last lines of the bridge's log, for /log (read it on the iPad
    instead of over Remote Desktop, which takes the screen away from VNC)."""

    def __init__(self, size: int = 400):
        super().__init__()
        self.lines: list[str] = []
        self.size = size
        self.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%H:%M:%S"))

    def emit(self, record):
        self.lines.append(self.format(record))
        del self.lines[:-self.size]


RECENT = RecentLog()
log.addHandler(RECENT)


async def log_handler(request: web.Request) -> web.Response:
    return web.Response(text="\n".join(RECENT.lines[::-1]) or "(nothing logged yet)",
                        headers={"Cache-Control": "no-store"})


def describe(data: bytes) -> str:
    text = "".join(chr(b) if 32 <= b < 127 else "." for b in data)
    return f"{data.hex(' ')}  |{text}|"


async def client_log(request: web.Request) -> web.Response:
    """Errors reported by the iPad, printed here so they can be seen on the PC."""
    try:
        body = await request.json()
        for entry in body.get("entries", [])[:20]:
            level = str(entry.get("level", "log"))[:10]
            (log.info if level == "info" else log.warning)("iPad %s: %s", level, str(entry.get("msg", ""))[:500])
    except (ValueError, AttributeError):
        pass
    return web.Response(status=204)


async def display_handler(request: web.Request) -> web.Response:
    """The iPad asks for a screen that fits it.

    mode "virtual": add (or resize) a virtual monitor with the iPad's shape;
                    falls back to "resize" if the driver isn't available.
    mode "resize":  change the resolution of an existing monitor (device).
    """
    try:
        body = await request.json()
        w, h = float(body["width"]), float(body["height"])
        scale = float(body.get("scale", 1.5))
        device = body.get("device") or None
        mode = body.get("mode", "resize")
        if (device is not None and not isinstance(device, str)) or mode not in ("virtual", "resize"):
            raise TypeError
    except (ValueError, KeyError, TypeError, AttributeError):
        raise web.HTTPBadRequest(text="expected {width, height, scale, mode, device?}")
    log.info("iPad asks for a %s screen for its %dx%d view", mode, w, h)
    if windows_util.session_state() not in ("console", "unknown"):
        log.info("Windows is not on the PC's screen (Remote Desktop); leaving the screens alone")
        return web.json_response({"ok": False, "reason": "remote"})
    if windows_util.is_locked():
        log.info("PC is locked; the iPad screen will be set up after sign-in")
        return web.json_response({"ok": False, "reason": "locked"})
    if mode == "virtual":
        vm = request.app[VIRTUAL]
        if vm.available():
            try:
                result = await asyncio.wait_for(vm.ensure(w, h, scale), timeout=60)
            except asyncio.TimeoutError:
                log.warning("virtual monitor setup timed out; using a real monitor instead")
                result = {"ok": False}
            if result.get("ok"):
                await update_share(request.app)
                return web.json_response(result)
            device = None  # fall back to the primary monitor
        else:
            log.info("virtual monitor not available; matching a real monitor instead")
    known = {m["device"] for m in request.app[DISPLAY].monitors()}
    if device and device not in known:
        raise web.HTTPBadRequest(text="unknown monitor")
    result = request.app[DISPLAY].request(w, h, scale, device)
    if not result.get("ok"):
        log.info("resolution matching skipped: %s", result.get("reason"))
    await update_share(request.app)
    return web.json_response(result)


def share_target(app: web.Application) -> tuple[dict | None, str]:
    """What TightVNC should send: (target for vnc_share, device or "all")."""
    mons = app[DISPLAY].monitors()
    primary = next((m for m in mons if m["primary"]), None)
    if len(mons) < 2 or primary is None:
        return None, "all"
    if windows_util.is_locked():
        return {"primary": True}, primary["device"]        # the sign-in screen
    choice = app[CHOICE].get("choice", "auto")
    if choice == "all":
        return None, "all"
    by_device = {m["device"]: m for m in mons}
    device = choice if choice in by_device else app[VIRTUAL].device
    m = by_device.get(device) or primary
    if m is primary:
        return {"primary": True}, primary["device"]
    return m, m["device"]


async def update_share(app: web.Application) -> None:
    share = app[SHARE]
    if share.sessions == 0 or not share.available():
        return
    if windows_util.session_state() not in ("console", "unknown"):
        return
    target, device = share_target(app)
    await asyncio.to_thread(share.apply, target, device)


async def share_whole_desktop_later(app: web.Application) -> None:
    await asyncio.sleep(5)
    if app[SHARE].sessions == 0:
        await asyncio.to_thread(app[SHARE].reset)


async def share_handler(request: web.Request) -> web.Response:
    """The iPad picks which monitor to see: "auto", "all" or a device name."""
    try:
        choice = str((await request.json())["choice"])
    except (ValueError, KeyError, TypeError):
        raise web.HTTPBadRequest(text="expected {choice}")
    request.app[CHOICE]["choice"] = choice
    await update_share(request.app)
    share = request.app[SHARE]
    return web.json_response({"ok": True, "shared": share.device if share.current else None})


async def monitors_handler(request: web.Request) -> web.Response:
    """Where each monitor sits in the VNC picture, which one is virtual,
    and whether the PC is locked (the sign-in screen is on the primary)."""
    vm = request.app[VIRTUAL]
    session = windows_util.session_state()
    # Over Remote Desktop, Windows reports the RDP window as the only monitor,
    # which has nothing to do with the picture VNC sends.
    mons = request.app[DISPLAY].monitors() if session in ("console", "unknown") else []
    sig = ", ".join(f"{m['device']} {m['w']}x{m['h']} at {m['ax']},{m['ay']}{' (main)' if m['primary'] else ''}"
                    for m in mons)
    if sig != request.app[STATUS].get("_monitors"):
        request.app[STATUS]["_monitors"] = sig
        log.info("monitors: %s", sig or "none reported")
    await update_share(request.app)      # follows lock / unlock and new monitors
    share = request.app[SHARE]
    return web.json_response({
        "monitors": mons,
        "virtual": vm.device,
        "locked": windows_util.is_locked(),
        "session": session,
        "resize": request.app[DISPLAY].available,
        "virtualAvailable": vm.available(),
        # The monitor TightVNC sends ("all" = whole desktop); null if it
        # sends the whole desktop and the iPad should pick a part itself.
        "shared": share.device if share.current else None,
    }, headers={"Cache-Control": "no-store"})


async def bring_here_handler(request: web.Request) -> web.Response:
    """Move SolidWorks (or the active window) onto the monitor the iPad shows."""
    try:
        device = (await request.json())["device"]
    except (ValueError, KeyError, TypeError):
        raise web.HTTPBadRequest(text="expected {device}")
    mon = next((m for m in request.app[DISPLAY].monitors() if m["device"] == device), None)
    if mon is None:
        raise web.HTTPBadRequest(text="unknown monitor")
    rect = {"x": mon["ax"], "y": mon["ay"], "w": mon["w"], "h": mon["h"]}
    title = await asyncio.to_thread(windows_util.move_app_to, rect)
    return web.json_response({"ok": bool(title), "window": title})


async def status_handler(request: web.Request) -> web.Response:
    """Last connection problem, so the iPad can show why it cannot connect."""
    st = {k: v for k, v in request.app[STATUS].items() if not k.startswith("_")}
    return web.json_response(st, headers={"Cache-Control": "no-store"})


async def index(request: web.Request) -> web.FileResponse:
    return web.FileResponse(request.app[CLIENT] / "index.html")


async def _quiet_resets(app: web.Application) -> None:
    """On Windows, asyncio prints a long traceback whenever a client drops a
    connection abruptly (e.g. the iPad switches apps). It is harmless; hide it."""
    loop = asyncio.get_running_loop()

    def handler(loop, context):
        if isinstance(context.get("exception"), (ConnectionResetError, ConnectionAbortedError)):
            return
        loop.default_exception_handler(context)

    loop.set_exception_handler(handler)


def make_app(target: tuple[str, int], client_dir: Path = CLIENT_DIR,
             allow: list[str] | None = DEFAULT_ALLOW,
             display: DisplayManager | None = None,
             virtual: VirtualMonitorManager | None = None,
             fixes: bool = False,
             share: VncShare | None = None) -> web.Application:
    app = web.Application(middlewares=[allowlist_mw, no_cache_mw])
    app[TARGET] = target
    app[CLIENT] = client_dir
    app[ALLOW] = None if allow is None else [ipaddress.ip_network(a, strict=False) for a in allow]
    app[STATUS] = {}
    app[FIXES] = {"enabled": fixes}
    app[SHARE] = share or VncShare(enabled=False)
    app[CHOICE] = {"choice": "auto"}
    app[DISPLAY] = display or DisplayManager(enabled=False)
    app[VIRTUAL] = virtual or VirtualMonitorManager(app[DISPLAY], enabled=False)
    app.on_startup.append(_quiet_resets)
    app.router.add_get("/websockify", websockify)
    app.router.add_get("/status", status_handler)
    app.router.add_post("/clientlog", client_log)
    app.router.add_post("/display", display_handler)
    app.router.add_get("/monitors", monitors_handler)
    app.router.add_post("/bringhere", bring_here_handler)
    app.router.add_post("/console", console_handler)
    app.router.add_get("/log", log_handler)
    app.router.add_post("/share", share_handler)
    app.router.add_get("/", index)
    app.router.add_static("/", client_dir, show_index=False, follow_symlinks=False)
    return app


def setup_logging(verbose: bool) -> None:
    """Log to the console from a separate thread: if the console window stops
    accepting output, the bridge itself must not freeze."""
    console = logging.StreamHandler()
    console.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%H:%M:%S"))
    q: queue.Queue = queue.Queue(10000)
    listener = logging.handlers.QueueListener(q, console)
    listener.start()
    atexit.register(listener.stop)

    class DropWhenFull(logging.handlers.QueueHandler):
        def enqueue(self, record):
            try:
                self.queue.put_nowait(record)
            except queue.Full:
                pass

    root = logging.getLogger()
    root.handlers[:] = [DropWhenFull(q)]
    root.setLevel(logging.DEBUG if verbose else logging.INFO)
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)


def no_quick_edit() -> None:
    """Clicking in a Windows console window starts a text selection
    ("QuickEdit") that freezes every program printing to it, which froze the
    bridge with the iPad stuck at "Connecting...". Turn it off for this window."""
    if sys.platform != "win32":
        return
    try:
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.GetStdHandle.restype = ctypes.c_void_p
        h = k.GetStdHandle(-10)  # STD_INPUT_HANDLE
        mode = ctypes.c_uint32(0)
        if k.GetConsoleMode(ctypes.c_void_p(h), ctypes.byref(mode)):
            ENABLE_QUICK_EDIT, ENABLE_EXTENDED_FLAGS = 0x40, 0x80
            k.SetConsoleMode(ctypes.c_void_p(h), (mode.value & ~ENABLE_QUICK_EDIT) | ENABLE_EXTENDED_FLAGS)
    except (OSError, AttributeError):
        pass


def local_addresses() -> list[str]:
    addrs = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addrs.add(info[4][0])
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # no packets sent; picks the LAN interface
            addrs.add(s.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--listen", default="0.0.0.0", help="address to listen on (default 0.0.0.0)")
    p.add_argument("--port", type=int, default=6080, help="port for the iPad to open (default 6080)")
    p.add_argument("--vnc", default="127.0.0.1:5900", help="VNC server host:port (default 127.0.0.1:5900)")
    p.add_argument("--cert", help="TLS certificate (PEM) to serve https/wss")
    p.add_argument("--key", help="TLS private key (PEM)")
    p.add_argument("--allow", action="append", metavar="CIDR",
                   help="client networks to allow (repeatable). Default: LAN + Tailscale ranges")
    p.add_argument("--allow-any", action="store_true", help="allow every client address (not recommended)")
    p.add_argument("--client-dir", type=Path, default=None,
                   help="folder containing the web app's index.html (found automatically)")
    p.add_argument("--no-resize", action="store_true",
                   help="never change the PC's display resolution to match the iPad")
    p.add_argument("--no-virtual", action="store_true",
                   help="never create a virtual monitor for the iPad")
    p.add_argument("--share", action="store_true",
                   help="ask TightVNC to send only the monitor the iPad shows (needs its control "
                        "interface; the iPad crops the whole desktop sharply without it)")
    p.add_argument("--no-fixes", action="store_true",
                   help="don't restart a stuck VNC service or move Windows back from Remote Desktop")
    p.add_argument("-v", "--verbose", action="store_true")
    a = p.parse_args(argv)

    setup_logging(a.verbose)
    no_quick_edit()

    ssl_ctx = None
    if a.cert:
        ssl_ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ssl_ctx.load_cert_chain(a.cert, a.key)

    client_dir = a.client_dir or find_client_dir()
    if client_dir is None or not (client_dir / "index.html").is_file():
        print("\nCannot find the CADPad web app (the 'client' folder with index.html).")
        print(f"Looked next to {HERE}.")
        print("Copy the WHOLE CADPad folder so it contains both 'host' and 'client', e.g.")
        print("    C:\\CADPad\\host\\start.bat")
        print("    C:\\CADPad\\client\\index.html")
        print("or pass --client-dir <path-to-client>.\n")
        raise SystemExit(2)

    allow = None if a.allow_any else (a.allow or DEFAULT_ALLOW)
    display = DisplayManager(enabled=not a.no_resize)
    virtual = VirtualMonitorManager(display, enabled=not a.no_virtual)
    share = VncShare(enabled=sys.platform == "win32" and a.share)
    atexit.register(virtual.shutdown)
    atexit.register(share.reset)        # runs first: whole desktop again
    app = make_app(parse_target(a.vnc), client_dir, allow, display, virtual,
                   fixes=sys.platform == "win32" and not a.no_fixes, share=share)

    scheme = "https" if ssl_ctx else "http"
    print(f"\nCADPad bridge -> VNC at {a.vnc}")
    print("Open one of these on the iPad (Safari, then Share > Add to Home Screen):")
    for ip in local_addresses() or ["<this-pc-ip>"]:
        print(f"    {scheme}://{ip}:{a.port}/")
    if virtual.available():
        print("Virtual monitor: an iPad-sized monitor is added while the iPad is connected.")
        try:
            if not ctypes.windll.shell32.IsUserAnAdmin():
                print("  Note: not running as Administrator, so custom iPad resolutions can't be")
                print("  added; the closest built-in size is used. Run start.bat as Administrator.")
        except (AttributeError, OSError):
            pass
    elif display.available:
        print("The display resolution follows the iPad while it is connected")
        print("(restored afterwards; start with --no-resize to turn this off).")
        if sys.platform == "win32" and not a.no_virtual:
            if windows_util.session_state() != "console":
                print("The virtual monitor driver can't be reached from Remote Desktop; it will be")
                print("used once Windows is back on the PC's own screen.")
            else:
                print("Tip: run install-virtual-display.ps1 once for a dedicated iPad-sized monitor.")
    print("Press Ctrl+C to stop.\n")
    web.run_app(app, host=a.listen, port=a.port, ssl_context=ssl_ctx, print=None,
                access_log=None)


if __name__ == "__main__":
    main()
