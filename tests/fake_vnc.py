"""Minimal RFB 3.8 server for tests: no auth, raw encoding, logs input as JSON lines.

Usage: python fake_vnc.py PORT LOGFILE [WIDTH HEIGHT]
"""

import asyncio
import json
import struct
import sys

W, H = 1600, 1000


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
    writer.write(bytes((1, 1)))            # one security type: None
    await reader.readexactly(1)
    writer.write(struct.pack(">I", 0))     # SecurityResult OK
    await reader.readexactly(1)            # ClientInit
    name = b"fake-solidworks"
    pf = struct.pack(">BBBBHHHBBBxxx", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
    writer.write(struct.pack(">HH", W, H) + pf + struct.pack(">I", len(name)) + name)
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
    port, path = int(sys.argv[1]), sys.argv[2]
    if len(sys.argv) > 4:
        W, H = int(sys.argv[3]), int(sys.argv[4])
    log = open(path, "a", buffering=1)
    server = await asyncio.start_server(lambda r, w: handle(r, w, log), "127.0.0.1", port)
    print("ready", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
