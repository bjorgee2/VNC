import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GestureEngine, BTN } from '../client/js/gestures.js';
import { comboEvents, textEvents, parseCombo } from '../client/js/keys.js';

// Fake clock + timers so long-press logic is deterministic.
function rig(opts = {}, bounds = { left: 0, top: 0, right: 1000, bottom: 800 }) {
    const log = [];
    const timers = new Map();
    let nextId = 1;
    let now = 0;
    const out = {
        pointer: (x, y, m) => log.push(['ptr', Math.round(x), Math.round(y), m]),
        wheel: (x, y, n, raw) => log.push(['wheel', Math.round(x), Math.round(y), n, raw]),
        hold: (k, d) => log.push(['hold', k, d]),
        action: (n) => log.push(['action', n]),
        nav: (a) => log.push(['nav', a]),
        localPan: (dx, dy) => log.push(['lpan', dx, dy]),
        localZoom: (f) => log.push(['lzoom', +f.toFixed(3)]),
    };
    const env = {
        setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimer: (id) => timers.delete(id),
        getBounds: () => bounds,
    };
    const e = new GestureEngine(out, opts, env);
    const api = {
        e, log,
        advance(ms) {
            now += ms;
            for (const [id, t] of [...timers]) {
                if (t.at <= now) { timers.delete(id); t.fn(); }
            }
        },
        ev(type, kind, id, x, y, extra = {}) {
            e.handle(type, { id, kind, x, y, t: now, buttons: 0, w: 1, h: 1, ...extra });
        },
        clear() { log.length = 0; },
        get now() { return now; },
    };
    return api;
}

const ptrs = (log) => log.filter((l) => l[0] === 'ptr');

test('pencil tap = left click at the contact point, even with wobble', () => {
    const r = rig();
    r.ev('down', 'pen', 1, 100, 100);
    r.ev('move', 'pen', 1, 103, 102); // within slop
    r.advance(80);
    r.ev('up', 'pen', 1, 103, 102);
    assert.deepEqual(ptrs(r.log).slice(-3), [
        ['ptr', 100, 100, 0], ['ptr', 100, 100, BTN.LEFT], ['ptr', 100, 100, 0],
    ]);
    // No button was pressed until the tap resolved.
    assert.equal(ptrs(r.log).filter((p) => p[3]).length, 1);
});

test('pencil drag presses at the origin, then follows', () => {
    const r = rig();
    r.ev('down', 'pen', 1, 100, 100);
    r.ev('move', 'pen', 1, 120, 100);
    r.ev('move', 'pen', 1, 150, 130);
    r.ev('up', 'pen', 1, 150, 130);
    assert.deepEqual(ptrs(r.log), [
        ['ptr', 100, 100, 0],
        ['ptr', 100, 100, BTN.LEFT],
        ['ptr', 120, 100, BTN.LEFT],
        ['ptr', 150, 130, BTN.LEFT],
        ['ptr', 150, 130, 0],
    ]);
});

test('pencil long-press = right click, no left click afterwards', () => {
    const r = rig();
    r.ev('down', 'pen', 1, 200, 200);
    r.advance(600);
    r.ev('move', 'pen', 1, 260, 260); // moving after the long press does nothing
    r.ev('up', 'pen', 1, 260, 260);
    const presses = ptrs(r.log).filter((p) => p[3]);
    assert.deepEqual(presses, [['ptr', 200, 200, BTN.RIGHT]]);
});

test('pencil hover moves the cursor without buttons', () => {
    const r = rig();
    r.ev('move', 'pen', 1, 10, 20);
    r.ev('move', 'pen', 1, 11, 22);
    assert.deepEqual(ptrs(r.log), [['ptr', 10, 20, 0], ['ptr', 11, 22, 0]]);
});

test('double tap with the pencil lands both clicks on the same pixel', () => {
    const r = rig();
    r.ev('down', 'pen', 1, 300, 300); r.advance(60); r.ev('up', 'pen', 1, 300, 300);
    r.advance(120);
    r.ev('down', 'pen', 2, 306, 304); r.advance(60); r.ev('up', 'pen', 2, 306, 304);
    const clicks = ptrs(r.log).filter((p) => p[3] === BTN.LEFT);
    assert.deepEqual(clicks, [['ptr', 300, 300, 1], ['ptr', 300, 300, 1]]);
});

test('palm: touches are ignored while and shortly after the pencil is used', () => {
    const r = rig();
    r.ev('move', 'pen', 1, 50, 50); // hovering
    r.clear();
    r.advance(100);
    r.ev('down', 'touch', 7, 400, 400);
    r.ev('move', 'touch', 7, 500, 500);
    r.ev('up', 'touch', 7, 500, 500);
    assert.deepEqual(r.log, []);
});

test('large contact is treated as a palm', () => {
    const r = rig();
    r.ev('down', 'touch', 7, 400, 400, { w: 90, h: 90 });
    r.ev('move', 'touch', 7, 500, 500);
    r.ev('up', 'touch', 7, 500, 500);
    assert.deepEqual(r.log, []);
});

test('pencil down cancels a finger gesture in progress and releases buttons', () => {
    const r = rig();
    r.ev('down', 'touch', 7, 400, 400);
    r.ev('move', 'touch', 7, 450, 400);
    r.ev('down', 'pen', 1, 100, 100);
    const masks = ptrs(r.log).map((p) => p[3]);
    assert.equal(masks.at(-1), 0);
    assert.ok(masks.includes(BTN.MIDDLE));
    // the finger's later events are ignored
    r.clear();
    r.ev('move', 'touch', 7, 480, 400);
    r.ev('up', 'touch', 7, 480, 400);
    assert.deepEqual(r.log, []);
});

test('one-finger drag orbits with the middle button', () => {
    const r = rig();
    r.ev('down', 'touch', 1, 500, 400);
    r.ev('move', 'touch', 1, 520, 400);
    r.ev('move', 'touch', 1, 560, 420);
    r.ev('up', 'touch', 1, 560, 420);
    assert.deepEqual(r.log, [
        ['nav', true],
        ['ptr', 500, 400, 0],
        ['ptr', 500, 400, BTN.MIDDLE],
        ['ptr', 520, 400, BTN.MIDDLE],
        ['ptr', 560, 420, BTN.MIDDLE],
        ['ptr', 560, 420, 0],
        ['nav', false],
    ]);
});

test('orbit re-grips at the screen edge so rotation never stops', () => {
    const r = rig({ rotateSensitivity: 2 });
    r.ev('down', 'touch', 1, 500, 400);
    r.ev('move', 'touch', 1, 520, 400);  // virtual 540
    r.ev('move', 'touch', 1, 760, 400);  // virtual 1020 -> beyond 994: regrip at center
    r.ev('move', 'touch', 1, 770, 400);  // center + 20
    const p = ptrs(r.log);
    assert.deepEqual(p.slice(3), [
        ['ptr', 540, 400, 0],            // release where we were
        ['ptr', 500, 400, 0],            // jump to the middle
        ['ptr', 500, 400, BTN.MIDDLE],   // grab again
        ['ptr', 520, 400, BTN.MIDDLE],
    ]);
});

test('two-finger drag pans with Ctrl + middle', () => {
    const r = rig();
    r.ev('down', 'touch', 1, 400, 400);
    r.ev('down', 'touch', 2, 500, 400);
    r.ev('move', 'touch', 1, 430, 440);
    r.ev('move', 'touch', 2, 530, 440);
    r.ev('up', 'touch', 1, 430, 440);
    r.ev('up', 'touch', 2, 530, 440);
    assert.deepEqual(r.log.slice(0, 4), [
        ['nav', true], ['ptr', 450, 400, 0], ['hold', 'Control', true], ['ptr', 450, 400, BTN.MIDDLE],
    ]);
    assert.deepEqual(r.log.slice(-4), [
        ['ptr', 480, 440, BTN.MIDDLE], ['ptr', 480, 440, 0], ['hold', 'Control', false], ['nav', false],
    ]);
});

test('pinch zooms with wheel notches at the pinch centre', () => {
    const r = rig({ zoomStep: 1.2 });
    r.ev('down', 'touch', 1, 400, 400);
    r.ev('down', 'touch', 2, 500, 400);   // d = 100
    r.ev('move', 'touch', 2, 530, 400);   // d = 130 -> 1 notch (1.2^1.44)
    r.ev('move', 'touch', 2, 600, 400);   // d = 200 -> 3 notches total
    r.ev('move', 'touch', 2, 520, 400);   // d = 120 -> back to 1
    r.ev('up', 'touch', 1, 400, 400);
    r.ev('up', 'touch', 2, 520, 400);
    const wheels = r.log.filter((l) => l[0] === 'wheel');
    assert.deepEqual(wheels, [
        ['wheel', 450, 400, 1, false],
        ['wheel', 450, 400, 2, false],
        ['wheel', 450, 400, -2, false],
    ]);
    assert.equal(ptrs(r.log).filter((p) => p[3]).length, 0); // no buttons pressed
});

test('finger taps: 1 = click, 2 = undo, 3 = escape', () => {
    const r = rig();
    r.ev('down', 'touch', 1, 100, 100); r.advance(50); r.ev('up', 'touch', 1, 100, 100);
    assert.deepEqual(ptrs(r.log).filter((p) => p[3]), [['ptr', 100, 100, BTN.LEFT]]);
    r.clear(); r.advance(1000);

    r.ev('down', 'touch', 1, 100, 100); r.ev('down', 'touch', 2, 200, 100);
    r.advance(80);
    r.ev('up', 'touch', 1, 100, 100); r.ev('up', 'touch', 2, 200, 100);
    assert.deepEqual(r.log, [['action', 'undo']]);
    r.clear(); r.advance(1000);

    r.ev('down', 'touch', 1, 100, 100); r.ev('down', 'touch', 2, 200, 100); r.ev('down', 'touch', 3, 300, 100);
    r.advance(80);
    r.ev('up', 'touch', 3, 300, 100); r.ev('up', 'touch', 1, 100, 100); r.ev('up', 'touch', 2, 200, 100);
    assert.deepEqual(r.log, [['action', 'escape']]);
});

test('slow finger tap is not a tap', () => {
    const r = rig({ fingerLongPress: 'none' });
    r.ev('down', 'touch', 1, 100, 100); r.advance(900); r.ev('up', 'touch', 1, 100, 100);
    assert.deepEqual(r.log, []);
});

test('finger long-press = right click', () => {
    const r = rig();
    r.ev('down', 'touch', 1, 100, 100); r.advance(600); r.ev('up', 'touch', 1, 100, 100);
    assert.deepEqual(ptrs(r.log).filter((p) => p[3]), [['ptr', 100, 100, BTN.RIGHT]]);
});

test('orbit then second finger switches to pan; lifting one finger ends it', () => {
    const r = rig();
    r.ev('down', 'touch', 1, 400, 400);
    r.ev('move', 'touch', 1, 430, 400);       // orbit
    r.ev('down', 'touch', 2, 530, 400);       // ends orbit
    r.ev('move', 'touch', 1, 430, 440);
    r.ev('move', 'touch', 2, 530, 440);       // pan
    r.ev('up', 'touch', 2, 530, 440);         // pan ends
    r.ev('move', 'touch', 1, 300, 300);       // must not start a new orbit
    r.ev('up', 'touch', 1, 300, 300);
    const navs = r.log.filter((l) => l[0] === 'nav').map((l) => l[1]);
    assert.deepEqual(navs, [true, false, true, false]);
    assert.ok(r.log.some((l) => l[0] === 'hold'));
    assert.equal(ptrs(r.log).at(-1)[3], 0);
});

test('magnify mode moves the local view, not the model', () => {
    const r = rig({ localMode: true });
    r.ev('down', 'touch', 1, 400, 400);
    r.ev('move', 'touch', 1, 420, 400);
    r.ev('move', 'touch', 1, 430, 410);
    r.ev('up', 'touch', 1, 430, 410);
    assert.ok(r.log.every((l) => l[0] === 'lpan'));
    assert.deepEqual(r.log.at(-1), ['lpan', 10, 10]);
    r.clear(); r.advance(1000);
    r.ev('down', 'touch', 1, 400, 400);
    r.ev('down', 'touch', 2, 500, 400);
    r.ev('move', 'touch', 2, 550, 400);
    assert.deepEqual(r.log.filter((l) => l[0] === 'lzoom'), [['lzoom', 1.5]]);
});

test('mouse/trackpad passes buttons straight through', () => {
    const r = rig();
    r.ev('down', 'mouse', 1, 10, 10, { buttons: 2 });  // DOM right
    r.ev('up', 'mouse', 1, 10, 10, { buttons: 0 });
    assert.deepEqual(ptrs(r.log), [['ptr', 10, 10, BTN.RIGHT], ['ptr', 10, 10, 0]]);
});

test('key combos', () => {
    assert.deepEqual(comboEvents('Ctrl+Z'), [
        [0xffe3, 'ControlLeft', true], [0x7a, 'KeyZ', true], [0x7a, 'KeyZ', false], [0xffe3, 'ControlLeft', false],
    ]);
    assert.deepEqual(parseCombo('F').key, [0x66, 'KeyF']);
    assert.deepEqual(parseCombo('Ctrl+7').key, [0x37, 'Digit7']);
    assert.deepEqual(parseCombo('Esc').key, [0xff1b, 'Escape']);
    assert.deepEqual(parseCombo('Shift+F5').mods, [[0xffe1, 'ShiftLeft']]);
    assert.throws(() => parseCombo('Hyper+X'));
    assert.deepEqual(textEvents('A1').map((e) => e[0]), [0xffe1, 0x41, 0x41, 0xffe1, 0x31, 0x31]);
});
