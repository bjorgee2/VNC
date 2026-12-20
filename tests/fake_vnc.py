"""Minimal RFB 3.8 server for tests: raw encoding, logs input as JSON lines.

Usage: python fake_vnc.py PORT LOGFILE [WIDTH HEIGHT] [--tight]

--tight: authenticate like TightVNC Server for Windows (Tight security type 16
with a VNC password challenge, then the Tight ServerInit extension). Any
password is accepted.
"""

import asyncio
import json
import struct
import sys

W, H = 1600, 1000
TIGHT = "--tight" in sys.argv


def frame() -> bytes:
    # Client asks for 32bpp, red shift 0 / green 8 / blue 16, little endian.
    row = bytearray()
    for x in range(W):
        row += bytes((40 + x * 60 // W, 45, 60 + x * 40 // W, 0))
    rows = []
    for y in range(H):
        r = bytearray(row)
        if y % 100 == 0:
            r[:] = bytes((90, 95, 110, 0)) * W
        else:
            for x in range(0, W, 100):
                r[x * 4:x * 4 + 4] = bytes((90, 95, 110, 0))
        # A "part" in the middle so screenshots show something.
        if H // 3 < y < 2 * H // 3:
            a, b = W // 3, 2 * W // 3
            r[a * 4:b * 4] = bytes((170, 180, 195, 0)) * (b - a)
        rows.append(bytes(r))
    return b"".join(rows)


async def handle(reader, writer, log):
    def emit(obj):
        log.write(json.dumps(obj) + "\n")
        log.flush()

    writer.write(b"RFB 003.008\n")
    await reader.readexactly(12)
    if TIGHT:
        writer.write(bytes((2, 16, 2)))    # TightVNC offers Tight + VNC auth
        await writer.drain()
        chosen = (await reader.readexactly(1))[0]
        emit({"t": "security", "v": chosen})
        if chosen == 16:
            writer.write(struct.pack(">I", 0))                       # no tunnels
            writer.write(struct.pack(">I", 1) + struct.pack(">i", 2) + b"STDV" + b"VNCAUTH_")
            await writer.drain()
            (auth,) = struct.unpack(">i", await reader.readexactly(4))
            emit({"t": "tightauth", "v": auth})
        writer.write(bytes(range(16)))     # VNC auth challenge
        await writer.drain()
        await reader.readexactly(16)       # DES response (not checked)
    else:
        writer.write(bytes((1, 1)))        # one security type: None
        await reader.readexactly(1)
    writer.write(struct.pack(">I", 0))     # SecurityResult OK
    await reader.readexactly(1)            # ClientInit
    name = b"fake-solidworks"
    pf = struct.pack(">BBBBHHHBBBxxx", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
    writer.write(struct.pack(">HH", W, H) + pf + struct.pack(">I", len(name)) + name)
    if TIGHT and chosen == 16:
        writer.write(struct.pack(">HHHxx", 0, 0, 0))  # Tight interaction caps: none
    await writer.drain()
    emit({"t": "connect"})
    fb = frame()
    try:
        while True:
            mt = (await reader.readexactly(1))[0]
            if mt == 0:
                await reader.readexactly(19)
            elif mt == 2:
                (n,) = struct.unpack(">xH", await reader.readexactly(3))
                encs = struct.unpack(f">{n}i", await reader.readexactly(4 * n))
                emit({"t": "encodings", "v": list(encs)})
            elif mt == 3:
                inc, x, y, w, h = struct.unpack(">BHHHH", await reader.readexactly(9))
                if not inc:
                    emit({"t": "refresh", "r": [x, y, w, h]})
                    writer.write(struct.pack(">xxH", 1) + struct.pack(">HHHHi", 0, 0, W, H, 0) + fb)
                    await writer.drain()
            elif mt == 4:
                down, ks = struct.unpack(">BxxI", await reader.readexactly(7))
                emit({"t": "key", "down": bool(down), "ks": ks})
            elif mt == 5:
                mask, x, y = struct.unpack(">BHH", await reader.readexactly(5))
                emit({"t": "ptr", "x": x, "y": y, "m": mask})
            elif mt == 6:
                (n,) = struct.unpack(">xxxI", await reader.readexactly(7))
                await reader.readexactly(n)
            else:
                emit({"t": "unknown", "v": mt})
                break
    except asyncio.IncompleteReadError:
        pass
    emit({"t": "disconnect"})
    writer.close()


async def main():
    global W, H
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port, path = int(args[0]), args[1]
    if len(args) > 3:
        W, H = int(args[2]), int(args[3])
    log = open(path, "a", buffering=1)
    server = await asyncio.start_server(lambda r, w: handle(r, w, log), "127.0.0.1", port)
    print("ready", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
