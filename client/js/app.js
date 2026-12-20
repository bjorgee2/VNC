import RFB from '../vendor/novnc/core/rfb.js';
import { initLogging } from '../vendor/novnc/core/util/logging.js';
import { getKeysym, getKeycode } from '../vendor/novnc/core/input/util.js';
import { GestureEngine, DEFAULTS as GESTURE_DEFAULTS } from './gestures.js';
import {
    comboEvents, textEvents, ACTIONS, MODIFIER_KEYS,
    DEFAULT_TOOLBAR, VIEWS_MENU, NUMPAD,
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

function flushDiag() {
    const entries = diag.queue.splice(0);
    if (!entries.length) return;
    fetch('clientlog', {
        method: 'POST', keepalive: true,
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
    navQuality: 2,           // ... while orbiting / panning / zooming
    compression: 2,
    toolbarJson: '',         // custom toolbar override (JSON array)
    matchResolution: true,   // ask the bridge to set the PC to the iPad's shape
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

function canvas() { return screenEl.querySelector('canvas'); }

function toRemote(x, y) {
    const c = canvas();
    if (!c || !c.width) return null;
    const r = c.getBoundingClientRect();
    const fx = Math.round((x - r.left) / r.width * c.width);
    const fy = Math.round((y - r.top) / r.height * c.height);
    return {
        x: Math.max(0, Math.min(c.width - 1, fx)),
        y: Math.max(0, Math.min(c.height - 1, fy)),
    };
}

// Visible part of the remote screen in client px (for orbit re-gripping).
function remoteBounds() {
    const c = canvas();
    if (!c) return null;
    const r = c.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    return {
        left: Math.max(r.left, s.left), top: Math.max(r.top, s.top),
        right: Math.min(r.right, s.right), bottom: Math.min(r.bottom, s.bottom),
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

// Lower JPEG quality while navigating so orbiting stays fluid.
let navCount = 0;
let navRestore = null;
function nav(active) {
    if (!rfb) return;
    navCount = Math.max(0, navCount + (active ? 1 : -1));
    clearTimeout(navRestore);
    if (navCount > 0) {
        if (rfb.qualityLevel !== settings.navQuality) rfb.qualityLevel = +settings.navQuality;
    } else {
        navRestore = setTimeout(() => { if (rfb) rfb.qualityLevel = +settings.quality; }, 300);
    }
}

// ---------------------------------------------------------------------------
// Local view (magnify) transform
// ---------------------------------------------------------------------------

const local = { s: 1, tx: 0, ty: 0, mode: false };

function applyLocal() {
    const r = stage.getBoundingClientRect();
    local.s = Math.max(1, Math.min(8, local.s));
    // Keep the zoomed view covering the stage.
    local.tx = Math.min(0, Math.max(r.width - r.width * local.s, local.tx));
    local.ty = Math.min(0, Math.max(r.height - r.height * local.s, local.ty));
    view.style.transform = `translate(${local.tx}px, ${local.ty}px) scale(${local.s})`;
    $('#reset-zoom').hidden = local.s === 1;
    hideMarker();
}

function localPan(dx, dy) { local.tx += dx; local.ty += dy; applyLocal(); }

function localZoom(f, cx, cy) {
    const r = stage.getBoundingClientRect();
    const ns = Math.max(1, Math.min(8, local.s * f));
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
    if (entry.keys) sendCombo(entry.keys);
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

function renderRail() {
    rail.replaceChildren();
    for (const entry of toolbarDef()) {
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
    if (rfb) { rfb.qualityLevel = +settings.quality; rfb.compressionLevel = +settings.compression; }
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
$('#reset-zoom').addEventListener('click', () => { local.s = 1; local.tx = 0; local.ty = 0; applyLocal(); });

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
    const url = settings.url.trim() || defaultUrl();
    rfb = new RFB(screenEl, url, {
        credentials: settings.password ? { password: settings.password } : undefined,
        wsProtocols: ['binary'],
    });
    rfb.scaleViewport = true;
    rfb.clipViewport = false;
    rfb.resizeSession = false;
    rfb.focusOnClick = false;
    rfb.qualityLevel = +settings.quality;
    rfb.compressionLevel = +settings.compression;
    rfb.background = '#1b1d21';

    rfb.addEventListener('connect', () => {
        connected = true;
        failures = 0;
        requestDisplay(true);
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
            explainFailure().then((why) => {
                if (userDisconnected) return;
                if (why && failures >= 2) {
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
async function requestDisplay(force = false) {
    if (!settings.matchResolution || settings.url.trim()) return;
    const r = stage.getBoundingClientRect();
    const key = `${Math.round(r.width)}x${Math.round(r.height)}@${settings.resolutionScale}`;
    if (!force && key === lastDisplayReq) return;
    lastDisplayReq = key;
    try {
        const res = await fetch('display', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ width: r.width, height: r.height, scale: +settings.resolutionScale }),
        });
        const out = await res.json();
        if (out.ok && out.changed) {
            setStatus(`PC display set to ${out.mode.split('@')[0].replace('x', ' × ')}`);
            setTimeout(() => { if (connected) setStatus(''); }, 2500);
        } else if (!out.ok) {
            console.info('Resolution matching:', out.reason);
        }
    } catch { /* older bridge without /display */ }
}

let displayTimer = 0;
new ResizeObserver(() => {
    clearTimeout(displayTimer);
    if (connected) displayTimer = setTimeout(() => requestDisplay(), 1200);
}).observe(document.querySelector('#stage'));

// Ask the bridge why the last connection failed (VNC server down, loopback
// connections refused, ...). Returns a message or ''.
async function explainFailure() {
    if (settings.url.trim()) return diag.lastError ? `Connection failed: ${diag.lastError}` : '';
    try {
        const r = await fetch('status', { cache: 'no-store' });
        const st = await r.json();
        if (st.error && Date.now() / 1000 - st.time < 30) return st.error;
    } catch { /* bridge unreachable */
        return 'Cannot reach the CADPad bridge on the PC. Is start.bat still running?';
    }
    return diag.lastError ? `Connection failed: ${diag.lastError}` : '';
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
new ResizeObserver(() => applyLocal()).observe(stage);
const params = new URLSearchParams(location.search);
if (params.has('autoconnect') || settings.password || params.has('nopassword')) connect();
else showConnect();

// Exposed for debugging and the automated tests.
window.cadpad = { engine, settings, get rfb() { return rfb; }, connect, disconnect, toRemote };
