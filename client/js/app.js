import RFB from '../vendor/novnc/core/rfb.js';
import { initLogging } from '../vendor/novnc/core/util/logging.js';
import { getKeysym, getKeycode } from '../vendor/novnc/core/input/util.js';
import { GestureEngine, DEFAULTS as GESTURE_DEFAULTS } from './gestures.js';
import {
    comboEvents, textEvents, ACTIONS, MODIFIER_KEYS,
    DEFAULT_TOOLBAR, VIEWS_MENU, NUMPAD, PINPAD,
} from './keys.js';

// ---------------------------------------------------------------------------
// Diagnostics: collect errors (ours and noVNC's) so they can be shown on the
// iPad and printed in the bridge window on the PC.
// ---------------------------------------------------------------------------

const diag = { lastError: '', queue: [], timer: 0 };

function report(level, args) {
    const msg = args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(' ');
    // Expected and harmless: plain-http warning, and noVNC's follow-up noise.
    if (/secure context|Tried changing state of a disconnected/i.test(msg)) return;
    if (level === 'error') diag.lastError = msg;
    diag.queue.push({ level, msg });
    clearTimeout(diag.timer);
    diag.timer = setTimeout(flushDiag, 250);
}

// Informational line for the bridge window (helps diagnose setups remotely).
function diagInfo(msg) {
    diag.queue.push({ level: 'info', msg });
    clearTimeout(diag.timer);
    diag.timer = setTimeout(flushDiag, 250);
}

function flushDiag() {
    const entries = diag.queue.splice(0);
    if (!entries.length) return;
    // No `keepalive`: Safari's keepalive POSTs leave stray bytes on the
    // connection, which broke the requests that followed.
    fetch('clientlog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries, ua: navigator.userAgent }),
    }).catch(() => {});
}

for (const level of ['error', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { orig(...args); report(level, args); };
}
initLogging('warn'); // re-bind noVNC's logger to the hooked console
window.addEventListener('error', (e) => report('error', [`${e.message} (${e.filename}:${e.lineno})`]));
window.addEventListener('unhandledrejection', (e) => report('error', [`Unhandled: ${e.reason?.stack || e.reason}`]));

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const STORE_KEY = 'cadpad.settings.v1';
const SETTINGS_DEFAULTS = {
    url: '',                 // empty = same host as this page, path /websockify
    password: '',
    rememberPassword: true,
    railSide: 'left',
    showMarker: true,
    cmdAsCtrl: true,         // ⌘ on a hardware keyboard sends Ctrl
    reverseZoom: false,      // flip pinch direction if it feels backwards
    quality: 6,              // JPEG quality 0-9 while idle
    lossless: true,          // ... or no JPEG at all once still: sharpest text
    navQuality: 2,           // ... while orbiting / panning / zooming
    compression: 2,
    toolbarJson: '',         // custom toolbar override (JSON array)
    displayMode: 'virtual',  // 'virtual' iPad-sized monitor | 'resize' a real one | 'off'
    screenChoice: 'auto',    // which monitor to show: 'auto' | 'all' | a device name
    resolutionScale: 1.5,    // PC pixels per iPad point: higher = more room, smaller UI
    ...Object.fromEntries(Object.entries(GESTURE_DEFAULTS).filter(([k]) => [
        'rotateSensitivity', 'panSensitivity', 'zoomStep', 'longPressMs',
        'fingerTap1', 'fingerTap2', 'fingerTap3', 'fingerLongPress', 'penLongPress',
        'oneFingerDrag', 'twoFingerDrag', 'palmRejectMs',
    ].includes(k))),
};

function loadSettings() {
    try {
        return { ...SETTINGS_DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') };
    } catch {
        return { ...SETTINGS_DEFAULTS };
    }
}

const settings = loadSettings();
if (settings.matchResolution === false) { settings.displayMode = 'off'; delete settings.matchResolution; }

function saveSettings() {
    const copy = { ...settings };
    if (!copy.rememberPassword) copy.password = '';
    localStorage.setItem(STORE_KEY, JSON.stringify(copy));
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);
const stage = $('#stage');
const view = $('#view');
const screenEl = $('#screen');
const overlay = $('#overlay');
const marker = $('#marker');
const ring = $('#ring');
const rail = $('#rail');
const statusEl = $('#status');
const connectDlg = $('#connect');
const kbd = $('#kbd');

let rfb = null;
let connected = false;
let reconnectTimer = null;
let failures = 0; // consecutive connection attempts that never got a picture
let userDisconnected = false;

function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = kind;
    statusEl.hidden = !text;
}

// ---------------------------------------------------------------------------
// Coordinate mapping: client px <-> remote framebuffer px
// ---------------------------------------------------------------------------

// noVNC keeps the whole remote desktop (all monitors: 11520 px wide with
// three 4K screens) in memory, and its on-screen canvas shows one rectangle
// of it, its "viewport", at full resolution. We point the viewport at the
// monitor being shown, so Safari only ever draws one monitor: sharp, and
// never too big for it.
function canvas() { return screenEl.querySelector('canvas'); }

// The whole remote desktop's size.
function fbSize() {
    const d = rfb?._display;
    return d && d.width ? { w: d.width, h: d.height } : null;
}

// The part of the remote desktop on screen.
function shownRegion() {
    const fb = fbSize();
    if (!fb) return null;
    return focusMonitor() || { x: 0, y: 0, w: fb.w, h: fb.h };
}

function applyViewport() {
    const d = rfb?._display;
    const r = shownRegion();
    if (!d || !r) return;
    d._clipViewport = true;                 // (the setter would reset the position)
    d.viewportChangeSize(r.w, r.h);
    const vp = d._viewportLoc;
    d.viewportChangePos(r.x - vp.x, r.y - vp.y);
    d.autoscale(stage.clientWidth, stage.clientHeight);
}

function toRemote(x, y) {
    const c = canvas();
    const m = shownRegion();
    if (!c || !m) return null;
    const r = c.getBoundingClientRect();
    if (!r.width) return null;
    const fx = Math.round(m.x + (x - r.left) / r.width * m.w);
    const fy = Math.round(m.y + (y - r.top) / r.height * m.h);
    // Stay on the monitor being shown, never stray onto a hidden one.
    return { x: Math.max(m.x, Math.min(m.x + m.w - 1, fx)), y: Math.max(m.y, Math.min(m.y + m.h - 1, fy)) };
}

// Visible part of the remote screen in client px (for orbit re-gripping).
function remoteBounds() {
    const R = regionLayout();
    if (!R) return null;
    const s = stage.getBoundingClientRect();
    const left = s.left + local.tx + R.x * local.s;
    const top = s.top + local.ty + R.y * local.s;
    return {
        left: Math.max(left, s.left), top: Math.max(top, s.top),
        right: Math.min(left + R.w * local.s, s.right), bottom: Math.min(top + R.h * local.s, s.bottom),
    };
}

// ---------------------------------------------------------------------------
// Sending input
// ---------------------------------------------------------------------------

function live() {
    return rfb && connected && rfb._sock;
}

function sendKey(keysym, code, down) {
    if (live()) rfb.sendKey(keysym, code, down);
}

function sendCombo(combo) {
    for (const [ks, code, down] of comboEvents(combo)) sendKey(ks, code, down);
}

function sendText(text) {
    for (const [ks, code, down] of textEvents(text)) sendKey(ks, code, down);
}

function runAction(name) {
    if (ACTIONS[name]) { sendCombo(ACTIONS[name]); return; }
    // Anything else is treated as a key combo, e.g. "Ctrl+Shift+Z" or "D".
    try { sendCombo(name); } catch (err) { console.warn(err.message); }
}

// Sticky modifiers from the toolbar: 'off' | 'once' | 'lock'
const sticky = { Control: 'off', Shift: 'off', Alt: 'off' };
const stickyHeld = new Set();

function pressSticky() {
    for (const [m, st] of Object.entries(sticky)) {
        if (st !== 'off' && !stickyHeld.has(m)) {
            const [ks, code] = MODIFIER_KEYS[m];
            sendKey(ks, code, true);
            stickyHeld.add(m);
        }
    }
}

function releaseSticky() {
    for (const m of stickyHeld) {
        const [ks, code] = MODIFIER_KEYS[m];
        sendKey(ks, code, false);
        if (sticky[m] === 'once') sticky[m] = 'off';
    }
    stickyHeld.clear();
    renderSticky();
}

// Pointer moves are coalesced to one per animation frame; button changes
// are sent immediately (after flushing any pending move).
let lastMask = 0;
let pendingMove = null;
let moveRaf = 0;

function rawPointer(p, mask) {
    if (live()) RFB.messages.pointerEvent(rfb._sock, p.x, p.y, mask);
}

function flushMove() {
    if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
    if (pendingMove) { rawPointer(pendingMove, lastMask); pendingMove = null; }
}

function pointer(x, y, mask) {
    const p = toRemote(x, y);
    if (!p) return;
    if (settings.showMarker) placeMarker(x, y);
    if (mask === lastMask) {
        pendingMove = p;
        if (!moveRaf) moveRaf = requestAnimationFrame(() => { moveRaf = 0; flushMove(); });
        return;
    }
    flushMove();
    if (lastMask === 0 && mask !== 0) pressSticky();
    rawPointer(p, mask);
    const wasDown = lastMask !== 0;
    lastMask = mask;
    if (wasDown && mask === 0) releaseSticky();
}

function wheel(x, y, notches, raw) {
    const p = toRemote(x, y);
    if (!p) return;
    flushMove();
    let up = notches > 0;
    if (!raw) {
        // SolidWorks (default settings): rolling the wheel toward you (down)
        // zooms in. A pinch-out is "zoom in".
        up = !up;
        if (settings.reverseZoom) up = !up;
    }
    const bit = up ? 8 : 16;
    for (let i = 0; i < Math.abs(notches); i++) {
        rawPointer(p, lastMask | bit);
        rawPointer(p, lastMask);
    }
}

// Picture quality: low JPEG quality while navigating so orbiting stays
// fluid; when still, lossless (or the "still" JPEG quality), and the shown
// area is sent again in full, since the VNC server only resends what changes.
let lossless = false;
const sendEncodings = RFB.messages.clientEncodings;
RFB.messages.clientEncodings = (sock, encs) =>
    // Without a JPEG quality level, Tight encoding is lossless.
    sendEncodings(sock, lossless ? encs.filter((e) => e < -32 || e > -23) : encs);

function setPictureMode(moving) {
    if (!rfb || !connected) return;
    lossless = !moving && !!settings.lossless;
    rfb._qualityLevel = +(moving ? settings.navQuality : settings.quality);
    rfb._sendEncodings();
    if (!moving) refreshPicture();
}

// Ask for the shown monitor (or the whole picture) again, not just changes.
function refreshPicture() {
    const m = shownRegion();
    if (!rfb || !connected || !m) return;
    RFB.messages.fbUpdateRequest(rfb._sock, false, m.x, m.y, m.w, m.h);
}

let navCount = 0;
let navRestore = null;
function nav(active) {
    if (!rfb) return;
    navCount = Math.max(0, navCount + (active ? 1 : -1));
    clearTimeout(navRestore);
    if (navCount > 0) {
        if (active && navCount === 1) setPictureMode(true);
    } else {
        navRestore = setTimeout(() => setPictureMode(false), 300);
    }
}

// ---------------------------------------------------------------------------
// Local view (magnify) transform
// ---------------------------------------------------------------------------

const local = { s: 1, tx: 0, ty: 0, mode: false };

// ---- monitors: with several screens, TightVNC sends one wide picture; show
// one monitor of it at a time (a virtual iPad-sized one when there is one).

const screens = { list: [], mapped: [], virtual: null, locked: false, session: 'console', shared: null, focus: null, key: '', warned: '' };

function focusMonitor() {
    return screens.mapped.find((m) => m.device === screens.focus) || null;
}

// Monitor rects in picture pixels. Windows reports physical pixels; if the VNC
// server captures at a different scale (display scaling), scale the layout
// uniformly as long as the overall shape matches.
function mapMonitors() {
    const fb = fbSize();
    const c = fb && { width: fb.w, height: fb.h };
    const list = screens.list;
    screens.mapped = [];
    if (!c || list.length < 2) return false;
    const W = Math.max(...list.map((m) => m.x + m.w));
    const H = Math.max(...list.map((m) => m.y + m.h));
    const kx = c.width / W, ky = c.height / H;
    if (Math.abs(kx / ky - 1) > 0.02) {
        const msg = `monitor layout ${W}x${H} does not match the VNC picture ${c.width}x${c.height}; showing all screens`;
        if (screens.warned !== msg) { screens.warned = msg; diagInfo(msg); }
        return false;
    }
    screens.mapped = list.map((m) => ({
        ...m, x: Math.round(m.x * kx), y: Math.round(m.y * ky), w: Math.round(m.w * kx), h: Math.round(m.h * ky),
    }));
    const msg = `monitors fit the picture ${c.width}x${c.height} (scale ${kx.toFixed(3)})`;
    if (screens.warned !== msg) { screens.warned = msg; diagInfo(msg); }
    return true;
}

function chooseFocus() {
    const list = screens.list;
    // The bridge has TightVNC send just one monitor: show the whole picture.
    if (screens.shared) { screens.mapped = []; return null; }
    if (!mapMonitors()) return null;
    const primary = list.find((m) => m.primary) || list[0];
    if (screens.locked) return primary.device;             // sign-in screen lives there
    const choice = settings.screenChoice;
    if (choice === 'all') return null;
    if (list.some((m) => m.device === choice)) return choice;
    if (screens.virtual && list.some((m) => m.device === screens.virtual)) return screens.virtual;
    return primary.device;
}

// The shown region in #view's own (untransformed) coordinates.
function regionLayout() {
    const c = canvas();
    if (!c || !c.width || !c.clientWidth) return null;
    return { x: c.offsetLeft, y: c.offsetTop, w: c.clientWidth, h: c.clientHeight };
}

function fitScale(R) {
    return Math.min(stage.clientWidth / R.w, stage.clientHeight / R.h);
}

function applyLocal() {
    const R = regionLayout();
    if (!R) { view.style.transform = ''; return; }
    const W = stage.clientWidth, H = stage.clientHeight;
    const s0 = fitScale(R);
    local.s = Math.max(s0, Math.min(s0 * 8, local.s));
    const s = local.s;
    // Centre the region when it is smaller than the stage; otherwise keep it
    // covering the stage while panning.
    const cw = R.w * s, ch = R.h * s;
    local.tx = cw <= W + 0.5 ? (W - cw) / 2 - R.x * s : Math.min(-R.x * s, Math.max(W - (R.x + R.w) * s, local.tx));
    local.ty = ch <= H + 0.5 ? (H - ch) / 2 - R.y * s : Math.min(-R.y * s, Math.max(H - (R.y + R.h) * s, local.ty));
    view.style.transform = `translate(${local.tx}px, ${local.ty}px) scale(${s})`;
    $('#reset-zoom').hidden = s <= s0 * 1.001;
    hideMarker();
}

function resetView() {
    const R = regionLayout();
    if (R) local.s = fitScale(R);
    applyLocal();
}

// Re-fit when the picture size, the stage or the shown monitor changes.
function refreshLayout() {
    const fb = fbSize();
    screens.focus = chooseFocus();
    const key = [fb?.w, fb?.h, stage.clientWidth, stage.clientHeight, screens.focus,
        screens.list.map((m) => `${m.device}:${m.x},${m.y},${m.w},${m.h}`).join('|'), screens.virtual, screens.shared].join();
    if (key !== screens.key) {
        screens.key = key;
        applyViewport();
        resetView();
        renderRail();
    }
}

// While Remote Desktop has Windows, VNC can't connect at all, so ask the
// bridge directly instead of waiting for a picture.
// Windows is in Remote Desktop (open, or closed without signing out).
const awayFromPC = (session) => session === 'remote' || session === 'disconnected';

// Never wait forever: after 20 s without a picture, find out why and retry.
let connectWatch = 0;
async function connectTimedOut() {
    if (connected || userDisconnected || !rfb) return;
    diagInfo('connecting took more than 20 s; retrying');
    try { rfb.disconnect(); } catch { /* the disconnect handler retries */ }
}

async function checkSession() {
    if (settings.url.trim()) return;
    try {
        const d = await (await fetch('monitors', { cache: 'no-store', signal: AbortSignal.timeout(5000) })).json();
        if (awayFromPC(d.session)) {
            screens.session = d.session;
            $('#rdp').hidden = false;
            setStatus('Windows is in Remote Desktop: tap “Bring Windows here”', 'warn');
        }
    } catch (err) {
        if (err?.name === 'TimeoutError') {
            setStatus('The bridge on the PC isn\u2019t answering. Is its window frozen? Click it and press Esc.', 'warn');
        }
    }
}

async function refreshMonitors() {
    if (!connected || settings.url.trim()) return;
    try {
        const r = await fetch('monitors', { cache: 'no-store' });
        const d = await r.json();
        const wasLocked = screens.locked;
        const wasRemote = awayFromPC(screens.session);
        screens.list = d.monitors || [];
        screens.virtual = d.virtual || null;
        screens.locked = !!d.locked;
        screens.session = d.session || 'console';
        screens.shared = d.shared || null;
        const remote = awayFromPC(screens.session);
        if (remote && !wasRemote) { $('#rdp').hidden = false; diagInfo('Windows is in a Remote Desktop session'); }
        if (!remote && wasRemote) {
            $('#rdp').hidden = true;
            if (pendingDisplay && !screens.locked) { pendingDisplay = false; requestDisplay(true); }
        }
        if (!screens.locked && wasLocked) {
            $('#pinpad').hidden = true;
            screens.key = '';           // zoom back out
            if (pendingDisplay) {
                pendingDisplay = false;
                requestDisplay(true);   // signed in: now make the iPad screen
            }
        }
        refreshLayout();
        if (screens.locked && !wasLocked) showSignIn();
        return;
    } catch { /* older bridge */ }
    refreshLayout();
}

// Locked PC: open the PIN pad, wake the lock screen so the PIN box shows,
// and zoom in on the middle of the main screen where Windows puts it.
function showSignIn() {
    $('#pinpad').hidden = false;
    renderRail();
    sendCombo('Ctrl');
    const R = regionLayout();
    if (!R) return;
    const s0 = fitScale(R);
    local.s = s0 * 1.8;
    local.tx = stage.clientWidth / 2 - (R.x + R.w / 2) * local.s;
    local.ty = stage.clientHeight / 2 - (R.y + R.h * 0.55) * local.s;
    applyLocal();
}

let flashTimer = 0;
function flash(text) {
    setStatus(text);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { if (connected) setStatus(''); }, 3000);
}

setInterval(() => { if (connected) refreshMonitors(); }, 3000);
setInterval(() => { if (connected) refreshLayout(); }, 700);

function localPan(dx, dy) { local.tx += dx; local.ty += dy; applyLocal(); }

function localZoom(f, cx, cy) {
    const r = stage.getBoundingClientRect();
    const ns = local.s * f;
    const px = cx - r.left, py = cy - r.top;
    local.tx = px - (px - local.tx) * (ns / local.s);
    local.ty = py - (py - local.ty) * (ns / local.s);
    local.s = ns;
    applyLocal();
}

function setLocalMode(on) {
    local.mode = on;
    engine.setOptions({ localMode: on });
    document.body.classList.toggle('local-mode', on);
    renderRail();
}

// ---------------------------------------------------------------------------
// Visual feedback
// ---------------------------------------------------------------------------

function placeMarker(x, y) {
    const r = stage.getBoundingClientRect();
    marker.style.transform = `translate(${x - r.left}px, ${y - r.top}px)`;
    marker.hidden = false;
}
function hideMarker() { marker.hidden = true; }

function feedback(kind, x, y) {
    const r = stage.getBoundingClientRect();
    if (kind === 'press') {
        ring.style.setProperty('--dur', `${settings.longPressMs}ms`);
        ring.style.left = `${x - r.left}px`;
        ring.style.top = `${y - r.top}px`;
        ring.className = '';
        void ring.offsetWidth; // restart animation
        ring.className = 'charging';
    } else if (kind === 'longpress') {
        ring.style.left = `${x - r.left}px`;
        ring.style.top = `${y - r.top}px`;
        ring.className = 'fired';
        setTimeout(() => { if (ring.className === 'fired') ring.className = ''; }, 350);
    } else if (kind === 'clear') {
        if (ring.className === 'charging') ring.className = '';
    }
}

// ---------------------------------------------------------------------------
// Gesture engine wiring
// ---------------------------------------------------------------------------

function gestureOpts() {
    const o = {};
    for (const k of Object.keys(GESTURE_DEFAULTS)) {
        if (k in settings) {
            const v = settings[k];
            o[k] = typeof GESTURE_DEFAULTS[k] === 'number' ? Number(v) : v;
        }
    }
    o.localMode = local.mode;
    return o;
}

const engine = new GestureEngine({
    pointer, wheel, nav, feedback, localPan, localZoom,
    hold: (m, down) => { const [ks, code] = MODIFIER_KEYS[m]; sendKey(ks, code, down); },
    action: (name) => runAction(name),
}, gestureOpts(), { getBounds: remoteBounds });

function norm(e) {
    return {
        id: e.pointerId,
        kind: e.pointerType === 'pen' ? 'pen' : e.pointerType === 'touch' ? 'touch' : 'mouse',
        x: e.clientX, y: e.clientY, t: e.timeStamp,
        buttons: e.buttons, w: e.width, h: e.height,
    };
}

overlay.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    closePopovers();
    try { overlay.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    engine.handle('down', norm(e));
});
overlay.addEventListener('pointermove', (e) => {
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    const last = evs.length ? evs[evs.length - 1] : e;
    const p = norm(e);
    p.x = last.clientX; p.y = last.clientY;
    engine.handle('move', p);
});
overlay.addEventListener('pointerup', (e) => { e.preventDefault(); engine.handle('up', norm(e)); });
overlay.addEventListener('pointercancel', (e) => engine.handle('cancel', norm(e)));
overlay.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'pen' && e.buttons === 0) hideMarker();
});
overlay.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey) {
        // Trackpad pinch arrives as ctrl+wheel.
        engine.out.wheel(e.clientX, e.clientY, e.deltaY < 0 ? 1 : -1, false);
    } else {
        engine.wheel(e.clientX, e.clientY, e.deltaY);
    }
}, { passive: false });
overlay.addEventListener('contextmenu', (e) => e.preventDefault());
// Stop iOS Safari from scrolling, zooming, selecting or showing callouts.
for (const t of ['touchstart', 'touchmove', 'touchend']) {
    overlay.addEventListener(t, (e) => e.preventDefault(), { passive: false });
}
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());
window.addEventListener('blur', () => { engine.reset(); releaseHardwareKeys(); });

// ---------------------------------------------------------------------------
// Keyboard: hardware keyboard + soft keyboard via a hidden input
// ---------------------------------------------------------------------------

const downKeys = new Map(); // code -> keysym

function isFormField(el) {
    return el && el !== kbd && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
}

function translateKeysym(e, ks) {
    if (settings.cmdAsCtrl && (ks === 0xffe7 || ks === 0xffe8 || ks === 0xffeb || ks === 0xffec)) {
        return 0xffe3; // Meta/Super -> Control_L
    }
    return ks;
}

window.addEventListener('keydown', (e) => {
    if (!connected || isFormField(document.activeElement)) return;
    if (e.isComposing || e.keyCode === 229 || e.key === 'Unidentified') return; // soft kbd -> beforeinput
    let ks = getKeysym(e);
    if (!ks) return;
    ks = translateKeysym(e, ks);
    const code = getKeycode(e);
    e.preventDefault();
    downKeys.set(code, ks);
    sendKey(ks, code, true);
});
window.addEventListener('keyup', (e) => {
    if (!connected || isFormField(document.activeElement)) return;
    const code = getKeycode(e);
    if (!downKeys.has(code)) return;
    e.preventDefault();
    const ks = downKeys.get(code);
    downKeys.delete(code);
    sendKey(ks, code, false);
});

function releaseHardwareKeys() {
    for (const [code, ks] of downKeys) sendKey(ks, code, false);
    downKeys.clear();
}

kbd.value = ' ';
kbd.addEventListener('beforeinput', (e) => {
    e.preventDefault();
    if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText') {
        if (e.data) sendText(e.data);
    } else if (e.inputType === 'deleteContentBackward') {
        sendCombo('Backspace');
    } else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
        sendCombo('Enter');
    }
});
kbd.addEventListener('blur', () => renderRail());

// ---------------------------------------------------------------------------
// Toolbar rail, popovers, number pad
// ---------------------------------------------------------------------------

function toolbarDef() {
    if (settings.toolbarJson.trim()) {
        try {
            const t = JSON.parse(settings.toolbarJson);
            if (Array.isArray(t)) return t;
        } catch { /* fall back to default */ }
    }
    return DEFAULT_TOOLBAR;
}

function runEntry(entry, btn) {
    if (entry.run) entry.run();
    else if (entry.keys) sendCombo(entry.keys);
    else if (entry.text) sendText(entry.text);
    else if (entry.action) runAction(entry.action);
    else if (entry.modifier) toggleSticky(entry.modifier);
    else if (entry.menu) openMenu(entry.menu, btn);
    else if (entry.ui) runUi(entry.ui, btn);
}

function runUi(ui, btn) {
    switch (ui) {
        case 'numpad': togglePanel($('#numpad')); break;
        case 'keyboard':
            if (document.activeElement === kbd) kbd.blur();
            else { kbd.focus(); }
            renderRail();
            break;
        case 'views': openMenu(VIEWS_MENU, btn); break;
        case 'local': setLocalMode(!local.mode); break;
        case 'settings': openSettings(); break;
        case 'screens': openMenu(screensMenu(), btn); break;
        case 'fit': runAction('zoomfit'); break;
    }
}

const lastStickyTap = {};
function toggleSticky(m) {
    const now = performance.now();
    const dbl = now - (lastStickyTap[m] || 0) < 350;
    lastStickyTap[m] = now;
    if (dbl) sticky[m] = 'lock';
    else sticky[m] = sticky[m] === 'off' ? 'once' : 'off';
    renderSticky();
}

function renderSticky() {
    for (const b of rail.querySelectorAll('[data-modifier]')) {
        b.dataset.state = sticky[b.dataset.modifier];
    }
}

function makeButton(entry) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = entry.label;
    if (entry.title) b.title = entry.title;
    if (entry.modifier) b.dataset.modifier = entry.modifier;
    if (entry.ui) b.dataset.ui = entry.ui;
    if (entry.wide) b.classList.add('wide');
    // pointerup fires without the iOS click delay and works with the Pencil.
    b.addEventListener('pointerdown', (e) => e.preventDefault()); // keep kbd focus
    b.addEventListener('click', (e) => { e.preventDefault(); runEntry(entry, b); });
    return b;
}

// The monitor on the iPad: the one TightVNC sends, or the part we show.
function shownDevice() {
    return screens.shared ? (screens.shared === 'all' ? null : screens.shared) : screens.focus;
}

function screensMenu() {
    const shown = shownDevice();
    const items = screens.list.map((m, i) => {
        const name = m.device === screens.virtual ? 'iPad screen' : m.primary ? 'Main screen' : `Screen ${i + 1}`;
        return {
            label: `${m.device === shown ? '● ' : ''}${name} · ${m.w}×${m.h}`,
            run: () => pickScreen(m.device === screens.virtual ? 'auto' : m.device),
        };
    });
    items.push({ label: `${shown ? '' : '● '}All screens`, run: () => pickScreen('all') });
    if (shown) {
        items.push({ label: 'Bring SolidWorks here', run: bringHere });
    }
    return items;
}

function pickScreen(choice) {
    settings.screenChoice = choice;
    saveSettings();
    sendScreenChoice();
    refreshLayout();
    if (settings.displayMode === 'resize') requestDisplay(true);
}

// Tell the bridge which monitor to have TightVNC send.
async function sendScreenChoice() {
    if (settings.url.trim()) return;
    try {
        const r = await fetch('share', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ choice: settings.screenChoice || 'auto' }),
        });
        if (r.ok) {
            screens.shared = (await r.json()).shared || null;
            refreshLayout();
            renderRail();
        }
    } catch { /* older bridge */ }
}

async function bringHere() {
    try {
        const r = await fetch('bringhere', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ device: shownDevice() }),
        });
        const d = await r.json();
        flash(d.ok ? `Moved "${d.window}" here` : 'SolidWorks window not found');
    } catch { flash('Could not move the window'); }
}

function renderRail() {
    rail.replaceChildren();
    for (const entry of toolbarDef()) {
        if (entry.ui === 'screens' && screens.list.length < 2) continue;
        if (entry.sep) { rail.appendChild(document.createElement('hr')); continue; }
        const b = makeButton(entry);
        if (entry.ui === 'local') b.classList.toggle('on', local.mode);
        if (entry.ui === 'keyboard') b.classList.toggle('on', document.activeElement === kbd);
        if (entry.ui === 'numpad') b.classList.toggle('on', !$('#numpad').hidden);
        rail.appendChild(b);
    }
    document.body.dataset.rail = settings.railSide;
    renderSticky();
}

function openMenu(items, anchor) {
    const pop = $('#popover');
    const wasOpen = !pop.hidden && pop.dataset.for === anchor.textContent;
    closePopovers();
    if (wasOpen) return;
    pop.replaceChildren(...items.map((entry) => {
        const b = makeButton(entry);
        b.addEventListener('click', () => closePopovers());
        return b;
    }));
    pop.dataset.for = anchor.textContent;
    const r = anchor.getBoundingClientRect();
    pop.hidden = false;
    const pr = pop.getBoundingClientRect();
    pop.style.top = `${Math.min(window.innerHeight - pr.height - 8, Math.max(8, r.top))}px`;
    if (settings.railSide === 'left') { pop.style.left = `${r.right + 8}px`; pop.style.right = ''; }
    else { pop.style.right = `${window.innerWidth - r.left + 8}px`; pop.style.left = ''; }
}

function closePopovers() { $('#popover').hidden = true; }

function togglePanel(panel) {
    panel.hidden = !panel.hidden;
    renderRail();
}

function buildNumpad() {
    const grid = $('#numpad .keys');
    for (const row of NUMPAD) {
        for (const k of row) {
            const entry = typeof k === 'string' ? { label: k, text: k } : k;
            grid.appendChild(makeButton(entry));
        }
    }
    $('#numpad .close').addEventListener('click', () => togglePanel($('#numpad')));
    makeDraggable($('#numpad'), $('#numpad header'));

    const pins = $('#pinpad .keys');
    for (const row of PINPAD) {
        for (const k of row) {
            const entry = typeof k === 'string' ? { label: k, text: k } : k;
            pins.appendChild(makeButton(entry));
        }
    }
    $('#pinpad .close').addEventListener('click', () => togglePanel($('#pinpad')));
    $('#pinpad .wake').addEventListener('pointerdown', (e) => e.preventDefault());
    $('#pinpad .wake').addEventListener('click', () => sendCombo('Ctrl'));
    makeDraggable($('#pinpad'), $('#pinpad header'));

    $('#rdp .close').addEventListener('click', () => togglePanel($('#rdp')));
    $('#rdp .move').addEventListener('click', async () => {
        setStatus('Bringing Windows back to the PC screen…');
        try {
            const r = await fetch('console', { method: 'POST' });
            const out = await r.json();
            if (out.ok) {
                $('#rdp').hidden = true;
                screens.session = 'console';
                flash('Windows is back on the PC screen');
                if (!connected) { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 1500); }
            }
            else { flash(`Could not move Windows: ${out.reason || 'unknown error'}`); diagInfo(`console move failed: ${out.reason}`); }
        } catch (err) { flash(`Could not move Windows: ${err}`); }
        setTimeout(refreshMonitors, 1500);
    });
    makeDraggable($('#rdp'), $('#rdp header'));
}

function makeDraggable(panel, handle) {
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const r = panel.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
        handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
        if (!start) return;
        panel.style.left = `${start.left + e.clientX - start.x}px`;
        panel.style.top = `${start.top + e.clientY - start.y}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    });
    handle.addEventListener('pointerup', () => { start = null; });
}

// ---------------------------------------------------------------------------
// Settings dialog
// ---------------------------------------------------------------------------

function openSettings() {
    const form = $('#settings form');
    for (const el of form.elements) {
        if (!el.name || !(el.name in settings)) continue;
        if (el.type === 'checkbox') el.checked = !!settings[el.name];
        else el.value = settings[el.name];
    }
    $('#settings').showModal();
}

function readSettingsForm() {
    const form = $('#settings form');
    for (const el of form.elements) {
        if (!el.name || !(el.name in settings)) continue;
        if (el.type === 'checkbox') settings[el.name] = el.checked;
        else if (el.type === 'number' || el.type === 'range') settings[el.name] = Number(el.value);
        else settings[el.name] = el.value;
    }
}

$('#settings form').addEventListener('submit', (e) => {
    e.preventDefault();
    readSettingsForm();
    if (settings.toolbarJson.trim()) {
        try { JSON.parse(settings.toolbarJson); } catch (err) {
            alert(`Toolbar JSON is invalid: ${err.message}`);
            return;
        }
    }
    saveSettings();
    engine.setOptions(gestureOpts());
    if (rfb) { rfb.compressionLevel = +settings.compression; setPictureMode(false); }
    if (!settings.showMarker) hideMarker();
    if (connected) requestDisplay();
    renderRail();
    $('#settings').close();
});
$('#settings .cancel').addEventListener('click', () => $('#settings').close());
$('#settings .reset').addEventListener('click', () => {
    if (!confirm('Reset all settings to defaults?')) return;
    const keep = { url: settings.url, password: settings.password };
    Object.assign(settings, SETTINGS_DEFAULTS, keep);
    saveSettings();
    openSettings();
});
$('#settings .disconnect').addEventListener('click', () => {
    $('#settings').close();
    disconnect();
});
$('#reset-zoom').addEventListener('click', () => resetView());

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

function defaultUrl() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/websockify`;
}

function connect() {
    clearTimeout(reconnectTimer);
    diag.lastError = '';
    userDisconnected = false;
    if (rfb) { try { rfb.disconnect(); } catch { /* ignore */ } }
    screenEl.replaceChildren();
    setStatus('Connecting…');
    checkSession();
    clearTimeout(connectWatch);
    connectWatch = setTimeout(connectTimedOut, 20000);
    const url = settings.url.trim() || defaultUrl();
    rfb = new RFB(screenEl, url, {
        credentials: settings.password ? { password: settings.password } : undefined,
        wsProtocols: ['binary'],
    });
    // noVNC fits the picture to the iPad. (Drawing it at full size instead
    // made Safari show nothing for a multi-monitor desktop: too big.)
    rfb.scaleViewport = true;
    rfb._updateClip = () => applyViewport();   // we choose what's on screen
    rfb._updateScale = () => {};
    rfb.clipViewport = false;
    rfb.resizeSession = false;
    rfb.focusOnClick = false;
    rfb.qualityLevel = +settings.quality;
    rfb.compressionLevel = +settings.compression;
    rfb.background = '#1b1d21';

    rfb.addEventListener('connect', () => {
        connected = true;
        clearTimeout(connectWatch);
        failures = 0;
        const fb = fbSize();
        diagInfo(`connected: picture ${fb?.w}x${fb?.h}, iPad view ${stage.clientWidth}x${stage.clientHeight}, ` +
            `screen mode ${settings.displayMode}`);
        sendScreenChoice().then(refreshMonitors).then(() => requestDisplay(true));
        setPictureMode(false);
        connectDlg.close();
        setStatus('');
        lastMask = 0;
    });
    rfb.addEventListener('disconnect', (e) => {
        connected = false;
        engine.reset();
        if (userDisconnected) {
            setStatus('Disconnected');
            showConnect();
        } else {
            failures++;
            setStatus('Connection lost, retrying…', 'warn');
            checkSession();
            explainFailure().then(({ why, fatal }) => {
                if (userDisconnected) return;
                if (fatal && failures >= 2) {
                    // A known setup problem: stop hammering and say what to fix.
                    userDisconnected = true;
                    setStatus('');
                    showConnect(why);
                    return;
                }
                if (why) setStatus(`${why} — retrying…`, 'warn');
                const delay = Math.min(10000, 1000 * 2 ** Math.min(failures, 4));
                reconnectTimer = setTimeout(connect, delay);
            });
        }
    });
    rfb.addEventListener('credentialsrequired', () => {
        if (settings.password) rfb.sendCredentials({ password: settings.password });
        else { userDisconnected = true; rfb.disconnect(); showConnect('A VNC password is required.'); }
    });
    rfb.addEventListener('securityfailure', (e) => {
        userDisconnected = true;
        settings.password = '';
        saveSettings();
        showConnect(`Authentication failed${e.detail.reason ? `: ${e.detail.reason}` : ''}`);
    });
    rfb.addEventListener('desktopname', (e) => { document.title = `${e.detail.name} · CADPad`; });
}

// Ask the bridge to switch the PC's display to the mode that best fits this
// iPad (shape + size). The bridge restores it after the iPad disconnects.
let lastDisplayReq = '';
let pendingDisplay = false;
async function requestDisplay(force = false) {
    if (settings.displayMode === 'off' || settings.url.trim()) return;
    // Wait for sign-in, or for Windows to come back from Remote Desktop.
    if (screens.locked || awayFromPC(screens.session)) { pendingDisplay = true; return; }
    const r = stage.getBoundingClientRect();
    const device = settings.displayMode === 'resize' ? screens.focus : null;
    const key = `${Math.round(r.width)}x${Math.round(r.height)}@${settings.resolutionScale}/${settings.displayMode}/${device}`;
    if (!force && key === lastDisplayReq) return;
    lastDisplayReq = key;
    if (settings.displayMode === 'virtual') setStatus('Preparing the iPad screen…');
    try {
        const res = await fetch('display', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                width: r.width, height: r.height, scale: +settings.resolutionScale,
                mode: settings.displayMode, device,
            }),
        });
        const out = await res.json();
        if (out.ok) {
            const size = out.mode.split('@')[0].replace('x', ' × ');
            if (out.virtual) {
                screens.virtual = out.device;
                flash(out.created ? `iPad screen ready (${size}). Screens ▸ Bring SolidWorks here` : `iPad screen ${size}`);
            } else if (out.changed) {
                flash(`PC display set to ${size}`);
            } else {
                setStatus('');
            }
        } else if (out.reason === 'locked' || out.reason === 'remote') {
            pendingDisplay = true;
            setStatus('');
        } else {
            setStatus('');
            diagInfo(`screen matching: ${out.reason}`);
        }
    } catch (err) {
        setStatus('');
        diagInfo(`screen request failed: ${err}`);
    }
    // The desktop changes size: pick up the new monitor layout.
    for (const ms of [600, 1500, 3000]) setTimeout(refreshMonitors, ms);
}

let displayTimer = 0;
new ResizeObserver(() => {
    clearTimeout(displayTimer);
    if (connected) displayTimer = setTimeout(() => requestDisplay(), 1200);
}).observe(document.querySelector('#stage'));

// Ask the bridge why the last connection failed (VNC server down, loopback
// connections refused, ...). Returns a message or ''.
// `fatal` means a setup problem the bridge diagnosed: stop retrying and show
// it. Anything else (a dropped connection, the VNC server restarting) is
// retried for as long as it takes.
async function explainFailure() {
    const generic = { why: diag.lastError ? `Connection failed: ${diag.lastError}` : '', fatal: false };
    if (settings.url.trim()) return generic;
    try {
        const r = await fetch('status', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        const st = await r.json();
        if (st.error && Date.now() / 1000 - st.time < 30) return { why: st.error, fatal: !st.transient };
    } catch { /* bridge unreachable */
        return { why: 'Cannot reach the CADPad bridge on the PC. Is start.bat still running?', fatal: false };
    }
    return generic;
}

function disconnect() {
    userDisconnected = true;
    clearTimeout(reconnectTimer);
    if (rfb) rfb.disconnect();
    showConnect();
}

function showConnect(message = '') {
    const f = $('#connect form');
    f.url.value = settings.url;
    f.url.placeholder = defaultUrl();
    f.password.value = settings.password;
    f.remember.checked = settings.rememberPassword;
    $('#connect .error').textContent = message;
    if (!connectDlg.open) connectDlg.showModal();
}

$('#connect form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    settings.url = f.url.value.trim();
    settings.password = f.password.value;
    settings.rememberPassword = f.remember.checked;
    saveSettings();
    connect();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

buildNumpad();
renderRail();
new ResizeObserver(() => refreshLayout()).observe(stage);
const params = new URLSearchParams(location.search);
if (params.has('autoconnect') || settings.password || params.has('nopassword')) connect();
else showConnect();

// Exposed for debugging and the automated tests.
window.cadpad = { engine, settings, get rfb() { return rfb; }, connect, disconnect, toRemote };
