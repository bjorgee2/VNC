# CADPad: SolidWorks on an iPad, built for the Apple Pencil

CADPad is a remote desktop client for running SolidWorks from an iPad. Ordinary
VNC apps treat the iPad as a poor mouse. CADPad maps each input to what
SolidWorks expects:

- **The Pencil is the mouse.** Hovering moves the cursor, so pre-selection
  highlighting works on M2 and later iPads. Tap to click, drag to drag, and hold
  to right-click.
- **Your fingers move the camera.** Drag to orbit, use two fingers to pan, and
  pinch to zoom. You never need a mode switch to look around while you sketch.
- **Your palm is ignored.** Touches made while the Pencil is near the glass are
  dropped.
- **A toolbar holds the keys you'd reach for**: Esc, Enter, Undo, sticky Ctrl
  and Shift for multi-select, the Shortcut Bar, and the standard views. A number
  pad is included for typing dimensions.

It's a web app (no App Store, no Xcode). It runs full screen from the iPad Home
Screen and talks to a normal VNC server on the PC through a small bridge that
ships with it.

```
iPad (Safari / Home Screen app)
   │  http + WebSocket, one port (6080)
   ▼
cadpad_bridge.py  ── on the SolidWorks PC: serves the app, relays to ↓
   │  TCP (localhost only)
   ▼
VNC server (TightVNC / UltraVNC / TigerVNC) ── sees the SolidWorks desktop
```

---

## Gestures

| Input | What SolidWorks gets |
|---|---|
| **Pencil hover** | Cursor moves (pre-highlight). Needs an iPad with Pencil hover (M2 or later iPad Pro, M2 or later iPad Air). |
| **Pencil tap** | Left click. Small wobble is ignored, so a tap never turns into a drag. |
| **Pencil double tap** | Double click. The second tap snaps onto the first, so you can double-click a dimension to edit it. |
| **Pencil drag** | Left drag: box select, drag sketch geometry, move handles. |
| **Pencil hold** (½ s, a ring fills) | Right click (context menu). |
| **One-finger drag** | Rotate view (middle-button drag). It never stops at the screen edge. |
| **Two-finger drag** | Pan (Ctrl + middle drag), 1:1 with your fingers. |
| **Pinch** | Zoom around the point between your fingers. |
| **One-finger tap** | Left click (for UI buttons when the Pencil is down). |
| **Two-finger tap** | Undo (Ctrl+Z). |
| **Three-finger tap** | Escape. |
| **Finger hold** | Right click. |
| **Hardware keyboard** | Passed through. ⌘ acts as Ctrl, so ⌘S saves and ⌘Z undoes. |
| **Trackpad / mouse** | Passed straight through, including the wheel. |

All finger actions can be changed in **⚙ Settings**.

### Toolbar

`Esc` `↵` `↶` `↷` `Del` · `Ctrl` `Shift` · `S` (Shortcut Bar) `⌖` (zoom to fit) `Views` · `123` `⌨` `🔍` `⚙`

- **Ctrl / Shift**: tap once to apply to the next click (for example, Ctrl-tap
  several edges to multi-select). Double-tap to lock it on. Tap again to turn it
  off.
- **123**: a number pad you can drag around, for dimensions. It has `mm`, `in`
  and `°`, plus `+ − × ÷ =`, because SolidWorks accepts units and equations in
  dimension fields.
- **⌨**: the iPad's full keyboard, for file names and feature names.
- **🔍 Magnify mode**: fingers zoom and pan the *iPad's view* of the desktop
  instead of the model. The Pencil keeps working. Use it to get close to small
  property-manager controls. Tap `1:1` to reset.
- **Views**: Normal To, Isometric, Front, Back, Top, Bottom, Left, Right, the
  view selector, Rebuild and Save.

The toolbar can be moved to the right side (for left-handers) and replaced
entirely in Settings with a JSON list. This adds your own SolidWorks shortcut
keys:

```json
[
  {"label": "Esc", "action": "escape"},
  {"label": "↶", "action": "undo"},
  {"sep": true},
  {"label": "Ctrl", "modifier": "Control"},
  {"label": "Line", "keys": "L"},
  {"label": "Dim", "keys": "D"},
  {"label": "Trim", "keys": "T"},
  {"label": "Views", "ui": "views"},
  {"label": "123", "ui": "numpad"},
  {"label": "⚙", "ui": "settings"}
]
```

Entry types:

| Entry | Effect |
|---|---|
| `keys` | Sends a combo such as `"Ctrl+Shift+Z"`, `"F5"`, `"Space"` or `"D"`. |
| `text` | Types text. |
| `action` | Runs a named action: `undo`, `redo`, `escape`, `enter`, `delete`, `save`, `zoomfit`, `shortcutbar`, `viewselector`, `normalto`, `iso`, `front`, `back`, `left`, `right`, `top`, `bottom`, `rebuild`. |
| `modifier` | A sticky modifier: `Control`, `Shift` or `Alt`. |
| `ui` | Opens app UI: `numpad`, `keyboard`, `views`, `local`, `settings`. |
| `menu` | A popover holding more entries. |

---

## Setup on the SolidWorks PC (Windows), once

### 1. Install a VNC server

**TightVNC Server** (free, simple) from https://www.tightvnc.com/ works well.

1. Install it as a service and set a **primary password**.
2. Open *TightVNC Service Configuration* → **Access Control** and tick
   **Allow loopback connections**. The bridge connects from `localhost`, so this
   is required.
3. Recommended: also tick **Allow only loopback connections**. Port 5900 then
   isn't reachable from the network; only the bridge can use it.

UltraVNC also works (enable *Allow Loopback Connections* in its Admin
Properties) and is often faster with its screen-capture driver. TigerVNC's
`winvnc4` works too.

**Troubleshooting:** if the iPad says *"Connection lost, retrying…"*, or the
bridge window shows `session start` and `session end` in the same second,
loopback connections are probably off. Tick *Allow loopback connections*,
press **Apply**, and reload the page on the iPad. For any other failure, the
bridge window shows the details: lines starting `iPad error:` are errors from
the iPad, and `VNC server sent only:` shows what the VNC server said before it
hung up. The iPad also shows the reason after two failed attempts.

### 2. Start the bridge

Copy the **whole** repository to a folder on the PC's local disk, for example
`C:\CADPad` (GitHub → *Code → Download ZIP*, then extract it). It must contain
both `host\` and `client\`. Then double-click **`C:\CADPad\host\start.bat`**.
Avoid running it from a network share: it works, but Python is slow there. The first run:

- creates a private Python environment in `host\.venv` and installs `aiohttp`.
  Python 3.10 or later is needed: `winget install Python.Python.3.12`.
- adds a Windows Firewall rule for port 6080 on **private** networks. Run it
  once as Administrator so it can add the rule.

The window prints the address to open, for example `http://192.168.1.50:6080/`.

Options (with `start.ps1`, or `cadpad_bridge.py` directly):

```
--vnc 127.0.0.1:5900     where the VNC server listens
--port 6080              port the iPad opens
--cert c.pem --key k.pem serve https/wss
--allow 192.168.1.0/24   restrict to specific networks (repeatable)
```

The bridge only accepts clients on private addresses (home LAN, Tailscale,
localhost). Anything else gets a 403.

To start it automatically, add a shortcut to `start.bat` in `shell:startup`, or
create a Task Scheduler task "At log on".

### 3. On the iPad

1. Open the printed address in **Safari** and enter the VNC password.
2. Choose **Share → Add to Home Screen**. Launched from there, CADPad runs full
   screen with no Safari toolbars, and Safari can't steal edge swipes.

---

## A virtual iPad-sized monitor (recommended)

With the free **Parsec Virtual Display Driver** installed, the bridge adds a
monitor that exists only for the iPad, shaped and sized like its screen. The
iPad shows just that monitor, and your real monitors are never changed.

1. Double-click **`host\install-virtual-display.bat`** once and approve the
   Administrator prompt. It installs the driver with winget
   (`Parsec.ParsecVDD`).
2. Run `start.bat` **as Administrator**. The bridge window says *"Virtual
   monitor: …"*.
3. Connect from the iPad. The first connect takes a few seconds longer while
   the iPad's exact resolution is added to the driver.
4. Open **🖥 Screens → Bring SolidWorks here** to move SolidWorks onto the
   iPad's monitor and maximize it there.

When the iPad disconnects, the monitor is removed after 20 seconds and Windows
moves its windows back. If the bridge is closed or crashes, the driver removes
the monitor by itself.

**🖥 Screens** (shown when the PC has more than one monitor) switches between
the iPad screen, any real monitor, and all screens at once. While the PC is
locked, the iPad switches to the main monitor automatically, because that's
where Windows shows the sign-in screen. It switches back once you've signed in.

Without the driver, the bridge falls back to changing a real monitor's
resolution (below). Choose the behavior in *Settings → Screen for the iPad*.
To switch this off on the PC, start the bridge with `--no-virtual`.

## Getting the best experience

- **Without the virtual monitor, the resolution changes automatically.** VNC shows the PC's real desktop
  scaled to fit, so a 4K desktop squeezed onto 11 inches makes SolidWorks' UI
  tiny. When the iPad connects, the bridge switches the PC's main display to
  the mode closest to the iPad's shape. For example, a 4K monitor becomes
  1600×1200 for an 11" iPad. It switches back 20 seconds after the iPad
  disconnects, or when the bridge stops.
  - Choose *Settings → PC resolution* (from "Largest text" to "Most room") to
    trade interface size against workspace.
  - Turn it off in Settings, or start the bridge with `--no-resize`.
  - The change is temporary and never saved. If the bridge window is closed
    abruptly, the next start (or a reboot) restores the original resolution.
  - The monitor at the PC shows the changed resolution while you're connected.
  - The modes on offer are the ones your monitor and GPU list. Turn on GPU
    scaling in the NVIDIA, AMD or Intel control panel for more 4:3 and 16:10
    choices. With no monitor attached, an HDMI dummy plug or a virtual display
    driver offers nearly any mode.
- **Several monitors.** The bridge has TightVNC send only the monitor the
  iPad shows (`tvnserver -controlservice -sharerect …`): the iPad-sized monitor,
  the main screen while the PC is locked, or the one you pick under 🖥 Screens.
  The whole desktop is shared again 5 seconds after the iPad disconnects.
  That keeps the picture sharp and small. If TightVNC's control interface is
  password-protected, this can't work and the iPad crops the whole desktop
  instead (blurrier); turn it off with `--no-share`.
- **Picture quality.** CADPad drops JPEG quality while you orbit, pan or zoom.
  When you stop, it switches to lossless and asks for the whole screen again,
  so text is as sharp as on the PC. On a slow network, turn off *Lossless when
  still* in Settings and use "Quality when still" instead.
- **Zoom direction backwards?** SolidWorks lets you reverse wheel zoom (*Tools →
  Options → View*), and CADPad has *Reverse pinch-zoom direction* in Settings.
  Flip either one.
- **Wi-Fi.** Use 5 or 6 GHz, with the PC on Ethernet if possible.
- **Locked PC.** The iPad pops up a PIN pad and zooms in on the sign-in box.
  If the box isn't showing, tap *Wake*. For a password, use ⌨.
- **Remote Desktop and VNC don't mix.** VNC only sees the PC's own screen.
  While Windows is in a Remote Desktop session, the iPad offers *Bring Windows
  here*. In fact the bridge does this by itself when the iPad connects: it
  ends Remote Desktop, leaves you signed in on the PC, and restarts TightVNC
  (which tends to hang after the switch). Close the Remote Desktop app rather
  than leaving it in the background, or it may reconnect and take Windows away
  again.
- **Bridge window.** Clicking inside a Windows console window used to freeze
  the bridge (Windows' "QuickEdit" selection), leaving the iPad at
  "Connecting…". The bridge now turns that off for its window. If an old copy
  freezes, click the window and press Esc.
- **PC log on the iPad.** Tap *PC log* in the connect screen or in Settings to
  read the bridge window from the iPad, without Remote Desktop.
- **Stuck at "Connecting…".** TightVNC sometimes greets and then stops
  answering, usually after Remote Desktop was used. The bridge notices and
  restarts the TightVNC service (at most every 90 seconds), and the iPad retries.
  Start the bridge with `--no-fixes` to turn this and the Remote Desktop
  handling off.

### Away from home

Install **Tailscale** on the PC and the iPad, then open
`http://<pc-tailscale-name>:6080/`. The Tailscale address range is already
allowed. For HTTPS, run `tailscale cert <name>` on the PC and pass the files
with `-Cert` and `-Key`. **Don't** port-forward 6080 or 5900 to the internet:
the VNC password is the only protection.

---

## Development

The code has no build step. These are plain ES modules.

```
client/              web app (served by the bridge)
  js/gestures.js     gesture engine: pure logic, unit tested
  js/keys.js         key combos, toolbar, number pad definitions
  js/app.js          DOM wiring, noVNC adapter, UI
  vendor/novnc/      noVNC 1.7 core (RFB protocol + decoders), MPL-2.0
host/
  cadpad_bridge.py   static server + WebSocket↔TCP relay (aiohttp)
  display.py         monitors; matches a monitor's resolution to the iPad
  virtual_display.py Parsec virtual monitor: add/remove/keep-alive, custom modes
  windows_util.py    lock-screen detection, move SolidWorks to a monitor
  start.bat/.ps1     Windows launcher
tests/
  gestures.test.mjs  gesture engine unit tests
  test_bridge.py     bridge tests
  fake_vnc.py        minimal RFB server that logs received input
  e2e.mjs            Chromium → client → bridge → fake VNC, end to end
```

```bash
npm test                          # gesture unit tests
python -m unittest discover -s tests   # bridge tests (pip install aiohttp)
npm run e2e                       # full end-to-end (needs Playwright + Chromium)
```

To try it on a Mac or Linux box without Windows, run
`python tests/fake_vnc.py 5900 /tmp/vnc.log`, then
`python host/cadpad_bridge.py`, and watch `/tmp/vnc.log` while you use the iPad.

### Why web first, and when to go native

Safari already exposes what matters: Pencil vs finger (`pointerType`), Pencil
hover, and multitouch. It also needs no developer account and updates instantly.

A native SwiftUI app would add:

- Pencil double-tap and squeeze (Pencil Pro), for example mapped to Esc or the
  Shortcut Bar.
- Hardware-keyboard shortcuts that iPadOS keeps from Safari.
- Video-codec streaming (H.264/HEVC) for smoother orbiting of big assemblies.

The gesture engine (`gestures.js`) is deliberately DOM-free so its behavior can
be ported 1:1. It is the spec for a Swift version.
