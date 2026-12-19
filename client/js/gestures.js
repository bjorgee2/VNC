// Gesture engine: turns raw pen / touch / mouse pointer events into
// SolidWorks-friendly remote mouse actions.
//
// It is pure logic with no DOM access, so it can be unit tested in Node.
// All coordinates are in client (CSS) pixels; the caller maps them onto
// the remote framebuffer.
//
// Input:  engine.handle(type, p)
//           type: 'down' | 'move' | 'up' | 'cancel'
//           p:    { id, kind: 'pen'|'touch'|'mouse', x, y, t, buttons, w, h }
//         engine.wheel(x, y, deltaY)  (trackpad / mouse wheel passthrough)
//
// Output (callbacks on `out`, all optional):
//   pointer(x, y, mask)        RFB button mask (1 left, 2 middle, 4 right)
//   wheel(x, y, notches, raw)  raw=false: from a pinch, notches > 0 = zoom in.
//                              raw=true: wheel passthrough, notches > 0 = scroll up.
//   hold(key, down)            hold/release a modifier ('Control')
//   action(name, x, y)         a named action ('undo', 'escape', ...)
//   nav(active)                a view-navigation gesture started/ended
//   feedback(kind, x, y)       'press' | 'longpress' | 'hover' | 'clear'
//   localPan(dx, dy)           local (client side) view pan
//   localZoom(factor, cx, cy)  local (client side) view zoom

export const BTN = { LEFT: 1, MIDDLE: 2, RIGHT: 4 };

export const DEFAULTS = {
    penSlop: 5,             // px the pencil may wobble before a tap becomes a drag
    touchSlop: 10,          // same, for fingers
    longPressMs: 500,       // hold this long without moving = right click
    tapMaxMs: 350,          // finger taps must finish within this
    doubleClickMs: 450,     // second click within this time...
    doubleClickDist: 16,    // ...and distance is snapped onto the first
    palmRejectMs: 700,      // ignore touches this soon after pencil activity
    palmSize: 60,           // ignore touches with a contact this large (px)
    rotateSensitivity: 1.0, // remote cursor travel per finger px when orbiting
    panSensitivity: 1.0,
    zoomStep: 1.12,         // pinch ratio that equals one wheel notch
    pinchThreshold: 14,     // px of finger-spread change that classifies a pinch
    regripMargin: 6,        // px from the edge where an orbit/pan re-grips
    fingerTap1: 'click',
    fingerTap2: 'undo',
    fingerTap3: 'escape',
    fingerLongPress: 'rightclick',
    penLongPress: 'rightclick',
    oneFingerDrag: 'rotate', // 'rotate' | 'pan' | 'leftdrag' | 'none'
    twoFingerDrag: 'pan',    // 'pan' | 'rotate' | 'none'
    localMode: false,        // fingers move the local view instead of the model
};

const noop = () => {};
const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

export class GestureEngine {
    constructor(out = {}, opts = {}, env = {}) {
        this.out = {
            pointer: noop, wheel: noop, hold: noop, action: noop, nav: noop,
            feedback: noop, localPan: noop, localZoom: noop, ...out,
        };
        this.opts = { ...DEFAULTS, ...opts };
        this.setTimer = env.setTimer || ((fn, ms) => setTimeout(fn, ms));
        this.clearTimer = env.clearTimer || ((id) => clearTimeout(id));
        // Returns the client rect of the remote screen {left, top, right, bottom}
        this.getBounds = env.getBounds || (() => null);

        this.pen = null;          // active pencil contact
        this.lastPenT = -Infinity;
        this.tg = null;           // active touch gesture
        this.ignored = new Set(); // touch ids rejected as palm
        this.drag = null;         // active virtual-cursor drag (rotate / pan)
        this.lastClick = null;
        this.mask = 0;            // last mask sent
        this.cursor = { x: 0, y: 0 };
    }

    setOptions(opts) { Object.assign(this.opts, opts); }

    // ---- output helpers -------------------------------------------------

    _ptr(x, y, mask) {
        this.cursor = { x, y };
        this.mask = mask;
        this.out.pointer(x, y, mask);
    }

    _click(x, y, button = BTN.LEFT, t = 0) {
        if (button === BTN.LEFT) {
            const lc = this.lastClick;
            if (lc && t - lc.t <= this.opts.doubleClickMs &&
                dist(x, y, lc.x, lc.y) <= this.opts.doubleClickDist) {
                x = lc.x; y = lc.y;   // land exactly on the first click
                this.lastClick = null; // a third tap starts a new pair
            } else {
                this.lastClick = { x, y, t };
            }
        }
        this._ptr(x, y, 0);
        this._ptr(x, y, button);
        this._ptr(x, y, 0);
    }

    _runAction(name, x, y, t) {
        switch (name) {
            case 'none': case undefined: case null: return;
            case 'click': this._click(x, y, BTN.LEFT, t); return;
            case 'rightclick': this._click(x, y, BTN.RIGHT, t); return;
            case 'middleclick': this._click(x, y, BTN.MIDDLE, t); return;
            default: this.out.action(name, x, y);
        }
    }

    // ---- public entry points ------------------------------------------

    handle(type, p) {
        if (p.kind === 'pen') return this._pen(type, p);
        if (p.kind === 'touch') return this._touch(type, p);
        return this._mouse(type, p);
    }

    wheel(x, y, deltaY) {
        if (this.drag) return;
        if (this.cursor.x !== x || this.cursor.y !== y) this._ptr(x, y, this.mask);
        // Browser deltaY > 0 means scroll down; treat ~100px as one notch.
        const notches = -Math.sign(deltaY) * Math.max(1, Math.round(Math.abs(deltaY) / 100));
        this.out.wheel(x, y, notches, true);
    }

    // Abort everything (e.g. on blur / disconnect) and release buttons.
    reset() {
        if (this.pen) { this.clearTimer(this.pen.timer); }
        if (this.tg) { this.clearTimer(this.tg.timer); }
        this._endDrag();
        if (this.mask) this._ptr(this.cursor.x, this.cursor.y, 0);
        this.pen = null;
        this.tg = null;
        this.ignored.clear();
        this.out.feedback('clear');
    }

    // ---- mouse / trackpad: straight passthrough -------------------------

    _mouse(type, p) {
        if (this.drag || this.pen) return;
        const b = p.buttons || 0;
        // DOM buttons: 1 left, 2 right, 4 middle -> RFB: 1 left, 4 right, 2 middle
        const mask = (b & 1) | ((b & 2) << 1) | ((b & 4) >> 1);
        this._ptr(p.x, p.y, type === 'cancel' ? 0 : mask);
    }

    // ---- Apple Pencil -----------------------------------------------------

    _pen(type, p) {
        this.lastPenT = p.t;
        const o = this.opts;

        if (type === 'down') {
            // Pencil wins: a resting palm or in-flight finger gesture is dropped.
            this._abortTouches();
            if (this.pen) this.clearTimer(this.pen.timer);
            const pen = { id: p.id, ox: p.x, oy: p.y, x: p.x, y: p.y, state: 'pending' };
            pen.timer = this.setTimer(() => {
                if (this.pen !== pen || pen.state !== 'pending') return;
                pen.state = 'consumed';
                this.out.feedback('longpress', pen.ox, pen.oy);
                this._runAction(o.penLongPress, pen.ox, pen.oy, p.t + o.longPressMs);
            }, o.longPressMs);
            this.pen = pen;
            // Make sure the remote cursor is where the pencil landed so
            // SolidWorks pre-selection highlights the right thing.
            this._ptr(p.x, p.y, 0);
            this.out.feedback('press', p.x, p.y);
            return;
        }

        const pen = this.pen;

        if (type === 'move') {
            if (!pen || pen.id !== p.id) {
                // Hover (Apple Pencil hover on M2+ iPads) moves the cursor.
                if (!this.drag && !this.tg?.mode) {
                    this._ptr(p.x, p.y, 0);
                    this.out.feedback('hover', p.x, p.y);
                }
                return;
            }
            pen.x = p.x; pen.y = p.y;
            if (pen.state === 'pending' && dist(p.x, p.y, pen.ox, pen.oy) > o.penSlop) {
                this.clearTimer(pen.timer);
                pen.state = 'drag';
                this.out.feedback('clear');
                // Press at the original contact point, then follow the pencil.
                this._ptr(pen.ox, pen.oy, BTN.LEFT);
            }
            if (pen.state === 'drag') this._ptr(p.x, p.y, BTN.LEFT);
            return;
        }

        // up / cancel
        if (!pen || pen.id !== p.id) return;
        this.clearTimer(pen.timer);
        this.pen = null;
        this.out.feedback('clear');
        if (pen.state === 'pending') {
            if (type === 'up') this._click(pen.ox, pen.oy, BTN.LEFT, p.t);
        } else if (pen.state === 'drag') {
            this._ptr(p.x, p.y, 0);
        }
    }

    // ---- fingers ------------------------------------------------------------

    _isPalm(p) {
        if (this.pen) return true;
        if (p.t - this.lastPenT < this.opts.palmRejectMs) return true;
        const size = Math.max(p.w || 0, p.h || 0);
        return size > this.opts.palmSize;
    }

    _abortTouches() {
        if (!this.tg) return;
        for (const id of this.tg.touches.keys()) this.ignored.add(id);
        this.clearTimer(this.tg.timer);
        this._endDrag();
        this.tg = null;
    }

    _snapshot(tg) {
        const pts = [...tg.touches.values()];
        const n = pts.length;
        const cx = pts.reduce((s, q) => s + q.x, 0) / n;
        const cy = pts.reduce((s, q) => s + q.y, 0) / n;
        const d = n >= 2 ? dist(pts[0].x, pts[0].y, pts[1].x, pts[1].y) : 0;
        return { n, cx, cy, d };
    }

    _touch(type, p) {
        const o = this.opts;
        if (type === 'down') {
            if (this._isPalm(p)) { this.ignored.add(p.id); return; }
            let tg = this.tg;
            if (!tg) {
                tg = this.tg = {
                    touches: new Map(), mode: null, phase: 'pending',
                    maxCount: 0, t0: p.t, moved: false, timer: null,
                };
            } else if (tg.mode) {
                // A finger added mid-gesture: finish the current one, then
                // re-classify with the new finger count (1 -> 2 is common).
                this._endMode();
                tg.moved = true;
                tg.phase = tg.touches.size + 1 <= 2 ? 'pending' : 'dead';
            }
            tg.touches.set(p.id, { x: p.x, y: p.y, x0: p.x, y0: p.y });
            tg.maxCount = Math.max(tg.maxCount, tg.touches.size);
            tg.start = this._snapshot(tg);
            tg.last = tg.start;
            if (tg.touches.size === tg.maxCount) { tg.tapX = tg.start.cx; tg.tapY = tg.start.cy; }
            this.clearTimer(tg.timer);
            if (tg.touches.size === 1 && tg.phase === 'pending' && !tg.moved) {
                tg.timer = this.setTimer(() => {
                    if (this.tg !== tg || tg.phase !== 'pending' || tg.moved ||
                        tg.touches.size !== 1) return;
                    tg.phase = 'dead';
                    const q = [...tg.touches.values()][0];
                    this.out.feedback('longpress', q.x, q.y);
                    this._runAction(o.fingerLongPress, q.x, q.y, p.t + o.longPressMs);
                }, o.longPressMs);
            }
            return;
        }

        if (this.ignored.has(p.id)) {
            if (type === 'up' || type === 'cancel') this.ignored.delete(p.id);
            return;
        }
        const tg = this.tg;
        if (!tg || !tg.touches.has(p.id)) return;

        if (type === 'move') {
            const q = tg.touches.get(p.id);
            q.x = p.x; q.y = p.y;
            const s = this._snapshot(tg);
            if (tg.phase === 'pending') this._classify(tg, s);
            if (tg.mode) this._updateMode(tg, s);
            tg.last = s;
            return;
        }

        // up / cancel
        tg.touches.delete(p.id);
        this.clearTimer(tg.timer);
        if (tg.mode) {
            this._endMode();
            tg.phase = 'dead';
        }
        if (tg.touches.size > 0) {
            // Lifting one finger of a multi-finger gesture never starts a
            // new gesture with the remaining fingers.
            if (tg.phase === 'pending' && tg.moved) tg.phase = 'dead';
            tg.start = this._snapshot(tg);
            return;
        }
        this.tg = null;
        const quick = p.t - tg.t0 <= o.tapMaxMs;
        if (type === 'up' && tg.phase === 'pending' && !tg.moved && quick) {
            const name = [null, o.fingerTap1, o.fingerTap2, o.fingerTap3][tg.maxCount];
            this._runAction(name, tg.tapX, tg.tapY, p.t);
        }
    }

    _classify(tg, s) {
        const o = this.opts;
        const st = tg.start;
        if (s.n === 1) {
            if (dist(s.cx, s.cy, st.cx, st.cy) <= o.touchSlop) return;
            tg.moved = true;
            this.clearTimer(tg.timer);
            const mode = o.localMode ? 'localpan' : o.oneFingerDrag;
            this._startMode(tg, mode, st);
        } else if (s.n === 2) {
            const spread = Math.abs(s.d - st.d);
            const travel = dist(s.cx, s.cy, st.cx, st.cy);
            if (spread <= o.pinchThreshold && travel <= o.touchSlop) return;
            tg.moved = true;
            if (o.localMode) {
                this._startMode(tg, 'localzoom', st);
            } else if (spread > o.pinchThreshold && spread > travel) {
                this._startMode(tg, 'zoom', st);
            } else {
                this._startMode(tg, o.twoFingerDrag, st);
            }
        } else if (dist(s.cx, s.cy, st.cx, st.cy) > o.touchSlop) {
            tg.moved = true;
            tg.phase = 'dead';
        }
    }

    _startMode(tg, mode, st) {
        tg.phase = 'active';
        if (!mode || mode === 'none') { tg.phase = 'dead'; return; }
        tg.mode = mode;
        tg.anchor = st;
        if (mode === 'rotate' || mode === 'pan') {
            this.out.nav(true);
            this._startDrag(mode, st.cx, st.cy);
        } else if (mode === 'leftdrag') {
            this._ptr(st.cx, st.cy, 0);
            this._ptr(st.cx, st.cy, BTN.LEFT);
        } else if (mode === 'zoom') {
            this.out.nav(true);
            tg.notches = 0;
            this._ptr(st.cx, st.cy, 0);
        }
    }

    _updateMode(tg, s) {
        const o = this.opts;
        switch (tg.mode) {
            case 'rotate': case 'pan':
                this._moveDrag(s.cx, s.cy); break;
            case 'leftdrag':
                this._ptr(s.cx, s.cy, BTN.LEFT); break;
            case 'zoom': {
                if (s.n < 2 || tg.anchor.d <= 0) break;
                const steps = Math.log(s.d / tg.anchor.d) / Math.log(o.zoomStep);
                const target = Math.trunc(steps);
                const diff = target - tg.notches;
                if (diff !== 0) {
                    tg.notches = target;
                    this.out.wheel(tg.anchor.cx, tg.anchor.cy, diff, false);
                }
                break;
            }
            case 'localpan':
                this.out.localPan(s.cx - tg.last.cx, s.cy - tg.last.cy); break;
            case 'localzoom':
                if (s.n >= 2 && tg.last.n >= 2 && tg.last.d > 0) {
                    this.out.localZoom(s.d / tg.last.d, s.cx, s.cy);
                }
                if (s.n === tg.last.n) this.out.localPan(s.cx - tg.last.cx, s.cy - tg.last.cy);
                break;
        }
    }

    _endMode() {
        const tg = this.tg;
        if (!tg || !tg.mode) return;
        if (tg.mode === 'rotate' || tg.mode === 'pan') {
            this._endDrag();
            this.out.nav(false);
        } else if (tg.mode === 'leftdrag') {
            this._ptr(this.cursor.x, this.cursor.y, 0);
        } else if (tg.mode === 'zoom') {
            this.out.nav(false);
        }
        tg.mode = null;
    }

    // ---- virtual-cursor drags (orbit / pan) ---------------------------------
    // The remote cursor is driven from the finger delta (scaled by the
    // sensitivity). If it would leave the remote screen, the button is
    // released, the cursor jumps back to the middle and the drag continues:
    // endless orbiting without hitting the screen edge.

    _startDrag(kind, x, y) {
        const sens = kind === 'rotate' ? this.opts.rotateSensitivity : this.opts.panSensitivity;
        this.drag = { kind, sens, ax: x, ay: y, vx: x, vy: y, fx: x, fy: y };
        this._grip(x, y);
    }

    _grip(x, y) {
        const d = this.drag;
        this._ptr(x, y, 0);
        if (d.kind === 'pan') this.out.hold('Control', true);
        this._ptr(x, y, BTN.MIDDLE);
    }

    _release() {
        const d = this.drag;
        this._ptr(d.vx, d.vy, 0);
        if (d.kind === 'pan') this.out.hold('Control', false);
    }

    _moveDrag(fx, fy) {
        const d = this.drag;
        if (!d) return;
        let vx = d.ax + (fx - d.fx) * d.sens;
        let vy = d.ay + (fy - d.fy) * d.sens;
        const b = this.getBounds();
        if (b) {
            const m = this.opts.regripMargin;
            if (vx < b.left + m || vx > b.right - m || vy < b.top + m || vy > b.bottom - m) {
                this._release();
                const cx = (b.left + b.right) / 2;
                const cy = (b.top + b.bottom) / 2;
                d.ax = cx; d.ay = cy; d.fx = fx; d.fy = fy;
                d.vx = cx; d.vy = cy;
                this._grip(cx, cy);
                return;
            }
        }
        d.vx = vx; d.vy = vy;
        this._ptr(vx, vy, BTN.MIDDLE);
    }

    _endDrag() {
        if (!this.drag) return;
        this._release();
        this.drag = null;
    }
}
