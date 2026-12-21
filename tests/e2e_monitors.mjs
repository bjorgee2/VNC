// End-to-end, multi-monitor: the iPad shows only one monitor of TightVNC's
// wide picture, pointer input stays on it, the Screens picker switches, and a
// locked PC jumps to the main screen. Run: node tests/e2e_monitors.mjs [shots]
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const shots = process.argv[2];
const work = mkdtempSync(path.join(tmpdir(), 'cadpad-mon-'));
const vncLog = path.join(work, 'vnc.log');
const lock = path.join(work, 'locked');
writeFileSync(vncLog, '');
const VNC = 17000 + Math.floor(Math.random() * 400);
const WEB = 17500 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = () => readFileSync(vncLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

function start(args) {
    const p = spawn('python3', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((res, rej) => {
        p.stdout.on('data', (d) => d.toString().includes('ready') && res(p));
        p.stderr.on('data', (d) => process.stderr.write(d));
        p.on('exit', (c) => rej(new Error(`exit ${c}`)));
    });
}

const procs = [];
let browser;
try {
    procs.push(await start([path.join(root, 'tests/fake_vnc.py'), VNC, vncLog]));
    procs.push(await start([path.join(root, 'tests/fake_bridge.py'), WEB, VNC, lock]));
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: shots ? 2 : 1 });
    page.on('pageerror', (e) => { console.error('PAGE ERROR', e); process.exitCode = 1; });
    await page.goto(`http://127.0.0.1:${WEB}/?nopassword`);
    await page.waitForFunction(() => document.querySelector('#screen canvas')?.width === 1600);
    // virtual monitor requested on connect, then shown
    await page.waitForFunction(() => document.body.innerText.includes('iPad screen ready') ||
        window.cadpad.toRemote(640, 410)?.x >= 1000, null, { timeout: 8000 });
    await sleep(800);
    if (shots) await page.screenshot({ path: path.join(shots, 'virtual-monitor.png') });

    // Centre of the stage maps to the centre of the virtual monitor (1300, 550).
    const stage = await page.evaluate(() => { const r = document.querySelector('#stage').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.left + 5, r.top + 5]; });
    let p = await page.evaluate(([x, y]) => window.cadpad.toRemote(x, y), stage);
    assert.ok(Math.abs(p.x - 1300) <= 2 && Math.abs(p.y - 550) <= 2, JSON.stringify(p));
    // A tap in the letterbox area is clamped onto the virtual monitor.
    p = await page.evaluate(([, , x, y]) => window.cadpad.toRemote(x, y), stage);
    assert.ok(p.x >= 1000 && p.y >= 100, JSON.stringify(p));
    console.log('ok  shows only the virtual monitor; input stays on it');

    // Pencil tap really lands there.
    const n = events().length;
    await page.evaluate(([x, y]) => {
        const ov = document.querySelector('#overlay');
        for (const [t, b] of [['pointerdown', 1], ['pointerup', 0]]) {
            ov.dispatchEvent(new PointerEvent(t, { pointerType: 'pen', pointerId: 5, clientX: x, clientY: y, buttons: b, bubbles: true }));
        }
    }, stage);
    await sleep(150);
    const click = events().slice(n).find((e) => e.t === 'ptr' && e.m === 1);
    assert.ok(click && click.x >= 1000, JSON.stringify(click));
    console.log('ok  pencil tap lands on the virtual monitor at', click.x, click.y);

    // Screens picker: lists both + All, and "Bring SolidWorks here".
    await page.click('#rail button[data-ui="screens"]');
    const labels = await page.$$eval('#popover button', (bs) => bs.map((b) => b.textContent));
    const k = Number(process.env.CADPAD_FAKE_SCALE || 1);
    const sz = (w, h) => `${Math.trunc(w * k)}×${Math.trunc(h * k)}`;
    assert.deepEqual(labels, [`Main screen · ${sz(1000, 1000)}`, `● iPad screen · ${sz(600, 900)}`, 'All screens', 'Bring SolidWorks here']);
    if (shots) await page.screenshot({ path: path.join(shots, 'screens-menu.png') });
    await page.click('#popover button:has-text("Bring SolidWorks here")');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Moved'));
    console.log('ok  Screens menu + Bring SolidWorks here');

    await page.click('#rail button[data-ui="screens"]');
    await page.click('#popover button:has-text("All screens")');
    await sleep(200);
    p = await page.evaluate(([x, y]) => window.cadpad.toRemote(x, y), stage);
    assert.ok(Math.abs(p.x - 800) <= 3, `all screens centre ${JSON.stringify(p)}`);
    console.log('ok  All screens shows the whole desktop');

    await page.click('#rail button[data-ui="screens"]');
    await page.click('#popover button:has-text("iPad screen")');
    await sleep(200);
    const vp = await page.evaluate(() => {
        const c = document.querySelector('#screen canvas'), d = window.cadpad.rfb._display;
        return { canvas: [c.width, c.height], fb: [d.width, d.height] };
    });
    assert.ok(vp.canvas[0] < vp.fb[0] && vp.canvas[1] < vp.fb[1] + 1, `only the shown monitor is drawn: ${JSON.stringify(vp)}`);
    if (shots) await page.screenshot({ path: path.join(shots, 'ipad-screen.png') });
    console.log('ok  only the shown monitor is drawn, at full resolution', JSON.stringify(vp));


    // Lock the PC: the iPad jumps to the main screen (sign-in), then back.
    writeFileSync(lock, '1');
    await page.waitForFunction(() => window.cadpad.toRemote(640, 410)?.x < 1000, null, { timeout: 6000 });
    console.log('ok  locked PC -> main screen');
    await page.waitForSelector('#pinpad:not([hidden])', { timeout: 2000 });
    assert.ok(await page.isVisible('#reset-zoom'), 'zoomed in on the sign-in box');
    if (shots) await page.screenshot({ path: path.join(shots, 'locked.png') });
    console.log('ok  PIN pad pops up and the sign-in box is zoomed in');
    rmSync(lock);
    await page.waitForFunction(() => window.cadpad.toRemote(640, 410)?.x >= 1000, null, { timeout: 6000 });
    await page.waitForSelector('#pinpad', { state: 'hidden', timeout: 2000 });
    assert.ok(!(await page.isVisible('#reset-zoom')), 'zoomed back out');
    console.log('ok  unlocked -> back to the iPad screen');

    // Remote Desktop in use: the iPad offers to bring Windows back.
    writeFileSync(lock + '.rdp', '1');
    await page.waitForSelector('#rdp:not([hidden])', { timeout: 6000 });
    await page.click('#rdp .move');
    await page.waitForSelector('#rdp', { state: 'hidden', timeout: 6000 });
    await page.waitForFunction(() => window.cadpad.toRemote(640, 410)?.x >= 1000, null, { timeout: 6000 });
    console.log('ok  Remote Desktop prompt brings Windows back');
    console.log('\nall multi-monitor checks passed');
} finally {
    if (browser) await browser.close();
    for (const p of procs) p.kill();
}
