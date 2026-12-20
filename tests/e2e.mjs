// End-to-end: headless Chromium -> CADPad client -> bridge -> fake VNC server.
// Synthesises Apple Pencil and finger pointer events and checks what the
// "SolidWorks PC" receives. Run: node tests/e2e.mjs [screenshot-dir]
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const shots = process.argv[2];
const work = mkdtempSync(path.join(tmpdir(), 'cadpad-e2e-'));
const logFile = path.join(work, 'vnc.log');
writeFileSync(logFile, '');
const VNC_PORT = 15900 + Math.floor(Math.random() * 500);
const WEB_PORT = 16080 + Math.floor(Math.random() * 500);

function start(cmd, args, ready) {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
        const onData = (d) => { if (d.toString().includes(ready)) resolve(p); };
        p.stdout.on('data', onData);
        p.stderr.on('data', (d) => { process.stderr.write(d); onData(d); });
        p.on('exit', (c) => reject(new Error(`${cmd} exited ${c}`)));
    });
}

const events = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const procs = [];
let browser;
try {
    procs.push(await start('python3', [path.join(root, 'tests/fake_vnc.py'), VNC_PORT, logFile], 'ready'));
    procs.push(await start('python3', [path.join(root, 'host/cadpad_bridge.py'),
        '--port', WEB_PORT, '--vnc', `127.0.0.1:${VNC_PORT}`, '--listen', '127.0.0.1'], 'Press Ctrl+C'));

    browser = await chromium.launch();
    // iPad Air 11" landscape, CSS pixels.
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: shots ? 2 : 1, hasTouch: true });
    page.on('pageerror', (e) => { console.error('PAGE ERROR', e); process.exitCode = 1; });
    await page.goto(`http://127.0.0.1:${WEB_PORT}/?nopassword`);
    await page.waitForFunction(() => window.cadpad.rfb && document.querySelector('#screen canvas')?.width === 1600);
    await sleep(300);
    if (shots) await page.screenshot({ path: path.join(shots, 'connected.png') });

    // Helpers that run in the page.
    await page.evaluate(() => {
        const ov = document.querySelector('#overlay');
        window.fire = (type, pointerType, id, x, y, buttons = 0) => {
            ov.dispatchEvent(new PointerEvent(type, {
                pointerType, pointerId: id, clientX: x, clientY: y, buttons,
                bubbles: true, cancelable: true, isPrimary: true, width: 1, height: 1,
            }));
        };
    });
    const fire = (...a) => page.evaluate((a) => window.fire(...a), a);
    const remote = (x, y) => page.evaluate(([x, y]) => window.cadpad.toRemote(x, y), [x, y]);
    const mark = () => events().length;
    const since = (n, t) => events().slice(n).filter((e) => !t || e.t === t);
    const flush = () => sleep(120);

    // 1. Pencil hover moves the cursor, no buttons.
    let n = mark();
    await fire('pointermove', 'pen', 2, 500, 300, 0);
    await flush();
    const hov = await remote(500, 300);
    assert.deepEqual(since(n, 'ptr').at(-1), { t: 'ptr', x: hov.x, y: hov.y, m: 0 });
    console.log('ok  pencil hover -> cursor move', hov);

    // 2. Pencil tap = one left click at the contact point.
    n = mark();
    await fire('pointerdown', 'pen', 2, 600, 400, 1);
    await fire('pointermove', 'pen', 2, 602, 401, 1);
    await fire('pointerup', 'pen', 2, 602, 401, 0);
    await flush();
    const tap = await remote(600, 400);
    const masks = since(n, 'ptr').map((e) => e.m);
    assert.deepEqual(masks.filter((m) => m), [1]);
    assert.ok(since(n, 'ptr').filter((e) => e.m === 1).every((e) => e.x === tap.x && e.y === tap.y));
    console.log('ok  pencil tap -> single left click at', tap);

    // 3. Pencil long-press = right click.
    n = mark();
    await fire('pointerdown', 'pen', 3, 700, 450, 1);
    await sleep(650);
    if (shots) await page.screenshot({ path: path.join(shots, 'longpress.png') });
    await fire('pointerup', 'pen', 3, 700, 450, 0);
    await flush();
    assert.deepEqual(since(n, 'ptr').filter((e) => e.m).map((e) => e.m), [4]);
    console.log('ok  pencil long-press -> right click');

    // 4. One finger drag = middle-button orbit. Wait out palm rejection first.
    await sleep(800);
    n = mark();
    await fire('pointerdown', 'touch', 10, 500, 400);
    for (let i = 1; i <= 10; i++) { await fire('pointermove', 'touch', 10, 500 + i * 10, 400); await sleep(20); }
    await fire('pointerup', 'touch', 10, 600, 400);
    await flush();
    const orbit = since(n, 'ptr');
    assert.ok(orbit.filter((e) => e.m === 2).length >= 3, 'middle drag');
    assert.equal(orbit.at(-1).m, 0);
    const encs = since(n, 'encodings');
    assert.ok(encs.length >= 1, 'quality lowered while orbiting');
    console.log('ok  finger drag -> middle-button orbit,', orbit.length, 'pointer msgs,', encs.length, 'quality switches');
    const jpeg = (e) => e.v.filter((v) => v >= -32 && v <= -23);
    assert.deepEqual(jpeg(encs[0]), [-32 + 2], 'JPEG quality 2 while moving');
    await sleep(500);
    const after = since(n, 'encodings').at(-1);
    assert.deepEqual(jpeg(after), [], 'lossless when still');
    assert.ok(since(n, 'refresh').length >= 1, 'full refresh when still');
    console.log('ok  lossless + full refresh once still');

    // 5. Two-finger drag = Ctrl + middle pan.
    await sleep(400);
    n = mark();
    await fire('pointerdown', 'touch', 11, 450, 400);
    await fire('pointerdown', 'touch', 12, 550, 400);
    for (let i = 1; i <= 6; i++) {
        await fire('pointermove', 'touch', 11, 450 + i * 10, 400 + i * 8);
        await fire('pointermove', 'touch', 12, 550 + i * 10, 400 + i * 8);
        await sleep(20);
    }
    await fire('pointerup', 'touch', 11, 510, 448);
    await fire('pointerup', 'touch', 12, 610, 448);
    await flush();
    const keys = since(n, 'key');
    assert.deepEqual(keys.map((k) => [k.ks, k.down]), [[0xffe3, true], [0xffe3, false]]);
    assert.ok(since(n, 'ptr').some((e) => e.m === 2));
    console.log('ok  two-finger drag -> Ctrl + middle pan');

    // 6. Pinch out = wheel zoom.
    await sleep(400);
    n = mark();
    await fire('pointerdown', 'touch', 13, 500, 400);
    await fire('pointerdown', 'touch', 14, 560, 400);
    for (let i = 1; i <= 8; i++) { await fire('pointermove', 'touch', 14, 560 + i * 15, 400); await sleep(20); }
    await fire('pointerup', 'touch', 13, 500, 400);
    await fire('pointerup', 'touch', 14, 680, 400);
    await flush();
    const wheelMsgs = since(n, 'ptr').filter((e) => e.m & 24);
    assert.ok(wheelMsgs.length >= 3, `wheel notches: ${wheelMsgs.length}`);
    assert.ok(wheelMsgs.every((e) => e.m === 16), 'pinch-out = wheel down (SolidWorks zoom in)');
    console.log('ok  pinch -> ', wheelMsgs.length, 'wheel notches');

    // 7. Two-finger tap = Ctrl+Z.
    await sleep(400);
    n = mark();
    await fire('pointerdown', 'touch', 15, 500, 400);
    await fire('pointerdown', 'touch', 16, 600, 400);
    await fire('pointerup', 'touch', 15, 500, 400);
    await fire('pointerup', 'touch', 16, 600, 400);
    await flush();
    assert.deepEqual(since(n, 'key').map((k) => [k.ks, k.down]),
        [[0xffe3, true], [0x7a, true], [0x7a, false], [0xffe3, false]]);
    console.log('ok  two-finger tap -> Ctrl+Z');

    // 8. Toolbar: sticky Ctrl then pencil click = Ctrl+click; Esc button.
    n = mark();
    await page.click('#rail button[data-modifier="Control"]');
    await fire('pointerdown', 'pen', 4, 650, 420, 1);
    await fire('pointerup', 'pen', 4, 650, 420, 0);
    await flush();
    let seq = since(n).filter((e) => e.t === 'key' || (e.t === 'ptr' && e.m));
    assert.deepEqual(seq.map((e) => e.t === 'key' ? `k${e.ks.toString(16)}${e.down ? 'v' : '^'}` : `m${e.m}`),
        ['kffe3v', 'm1', 'kffe3^']);
    const state = await page.getAttribute('#rail button[data-modifier="Control"]', 'data-state');
    assert.equal(state, 'off', 'one-shot Ctrl clears after the click');
    n = mark();
    await page.click('#rail button[title^="Escape"]');
    await flush();
    assert.deepEqual(since(n, 'key').map((k) => k.ks), [0xff1b, 0xff1b]);
    console.log('ok  sticky Ctrl + pencil click, Esc button');

    // 9. Number pad typing "-12.5mm" + Enter.
    n = mark();
    await page.click('#rail button[title^="Number pad"]');
    for (const label of ['−', '1', '2', '.', '5', 'mm', '↵']) {
        await page.locator('#numpad .keys button', { hasText: new RegExp(`^${label.replace('.', '\\.')}$`) }).click();
    }
    await flush();
    const typed = since(n, 'key').filter((k) => k.down && k.ks !== 0xffe1)
        .map((k) => k.ks === 0xff0d ? '⏎' : String.fromCharCode(k.ks)).join('');
    assert.equal(typed, '-12.5mm⏎');
    await page.click('#rail button[title="Standard views"]');
    assert.ok(await page.isVisible('#popover'));
    if (shots) { await sleep(100); await page.screenshot({ path: path.join(shots, 'numpad-views.png') }); }
    await page.click('#rail button[title="Standard views"]');
    assert.ok(await page.isHidden('#popover'), 'views popover toggles closed');
    await page.click('#numpad .close');
    assert.ok(await page.isHidden('#numpad'));
    console.log('ok  number pad typed', typed);

    // 10. Hardware keyboard: Cmd+S becomes Ctrl+S.
    n = mark();
    await page.keyboard.down('Meta');
    await page.keyboard.press('s');
    await page.keyboard.up('Meta');
    await flush();
    assert.deepEqual(since(n, 'key').map((k) => [k.ks, k.down]),
        [[0xffe3, true], [0x73, true], [0x73, false], [0xffe3, false]]);
    console.log('ok  hardware ⌘S -> Ctrl+S');

    if (shots) {
        await page.click('#rail button[title="Settings"]');
        await sleep(150);
        await page.screenshot({ path: path.join(shots, 'settings.png') });
    }
    console.log('\nall end-to-end checks passed');
} finally {
    if (browser) await browser.close();
    for (const p of procs) p.kill();
}
