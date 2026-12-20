// Key combo parsing ("Ctrl+Shift+Z", "Esc", "F", "Ctrl+7") -> keysym sequences,
// plus the default SolidWorks toolbar definition.

const NAMED = {
    ctrl: [0xffe3, 'ControlLeft'], control: [0xffe3, 'ControlLeft'],
    shift: [0xffe1, 'ShiftLeft'], alt: [0xffe9, 'AltLeft'], win: [0xffeb, 'MetaLeft'],
    esc: [0xff1b, 'Escape'], escape: [0xff1b, 'Escape'],
    enter: [0xff0d, 'Enter'], return: [0xff0d, 'Enter'],
    tab: [0xff09, 'Tab'], space: [0x20, 'Space'],
    backspace: [0xff08, 'Backspace'], delete: [0xffff, 'Delete'], del: [0xffff, 'Delete'],
    insert: [0xff63, 'Insert'], home: [0xff50, 'Home'], end: [0xff57, 'End'],
    pageup: [0xff55, 'PageUp'], pagedown: [0xff56, 'PageDown'],
    left: [0xff51, 'ArrowLeft'], up: [0xff52, 'ArrowUp'],
    right: [0xff53, 'ArrowRight'], down: [0xff54, 'ArrowDown'],
};
for (let i = 1; i <= 12; i++) NAMED['f' + i] = [0xffbe + i - 1, 'F' + i];

const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';

// Keysym for a single printable character (Latin-1 maps 1:1, others use
// the Unicode keysym range).
export function charKeysym(ch) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
    return 0x01000000 | cp;
}

function charCode(ch) {
    if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
    if (/^[0-9]$/.test(ch)) return 'Digit' + ch;
    return '';
}

// Parse "Ctrl+Shift+Z" into { mods: [[keysym, code]...], key: [keysym, code] }.
export function parseCombo(combo) {
    const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
    // "Ctrl++" style: a trailing empty part means the "+" key itself.
    if (combo.endsWith('++')) parts.push('+');
    if (!parts.length) throw new Error(`Empty key combo: "${combo}"`);
    const mods = [];
    for (const m of parts.slice(0, -1)) {
        const k = NAMED[m.toLowerCase()];
        if (!k) throw new Error(`Unknown modifier "${m}" in "${combo}"`);
        mods.push(k);
    }
    const last = parts[parts.length - 1];
    let key = NAMED[last.toLowerCase()];
    if (!key) {
        if ([...last].length !== 1) throw new Error(`Unknown key "${last}" in "${combo}"`);
        // A combo names a key, not a character: "F" is the F key (lowercase
        // keysym), just like a real keyboard. Use "Shift+F" for capital F.
        const ch = /^[A-Z]$/.test(last) ? last.toLowerCase() : last;
        key = [charKeysym(ch), charCode(ch)];
    }
    return { mods, key };
}

// Turn a combo string into a flat list of [keysym, code, down] events.
export function comboEvents(combo) {
    const { mods, key } = parseCombo(combo);
    const ev = [];
    for (const m of mods) ev.push([m[0], m[1], true]);
    ev.push([key[0], key[1], true], [key[0], key[1], false]);
    for (const m of [...mods].reverse()) ev.push([m[0], m[1], false]);
    return ev;
}

// Typing text: shifted characters get an explicit Shift press, which the
// Windows VNC servers need to produce the right character.
export function textEvents(text) {
    const ev = [];
    for (const ch of text) {
        if (ch === '\n') { ev.push([0xff0d, 'Enter', true], [0xff0d, 'Enter', false]); continue; }
        const ks = charKeysym(ch);
        const code = charCode(ch);
        const shift = /[A-Z]/.test(ch) || SHIFTED.includes(ch);
        if (shift) ev.push([0xffe1, 'ShiftLeft', true]);
        ev.push([ks, code, true], [ks, code, false]);
        if (shift) ev.push([0xffe1, 'ShiftLeft', false]);
    }
    return ev;
}

export const MODIFIER_KEYS = {
    Control: [0xffe3, 'ControlLeft'],
    Shift: [0xffe1, 'ShiftLeft'],
    Alt: [0xffe9, 'AltLeft'],
};

// Named actions used by gestures and toolbar buttons.
export const ACTIONS = {
    undo: 'Ctrl+Z',
    redo: 'Ctrl+Y',
    escape: 'Esc',
    enter: 'Enter',
    delete: 'Delete',
    save: 'Ctrl+S',
    zoomfit: 'F',
    shortcutbar: 'S',
    viewselector: 'Space',
    normalto: 'Ctrl+8',
    iso: 'Ctrl+7',
    front: 'Ctrl+1',
    back: 'Ctrl+2',
    left: 'Ctrl+3',
    right: 'Ctrl+4',
    top: 'Ctrl+5',
    bottom: 'Ctrl+6',
    rebuild: 'Ctrl+B',
};

// Default left-rail toolbar. Each entry is one of:
//   { label, keys: 'Ctrl+Z' }            send a combo
//   { label, action: 'undo' }            named action from ACTIONS
//   { label, modifier: 'Control' }       sticky modifier (tap = next click, double tap = lock)
//   { label, ui: 'numpad' | 'keyboard' | 'views' | 'local' | 'settings' | 'fit' }
//   { label, menu: [ ...entries ] }      popover with more entries
//   { sep: true }                        separator
export const DEFAULT_TOOLBAR = [
    { label: 'Esc', action: 'escape', title: 'Escape: cancel / close' },
    { label: '↵', action: 'enter', title: 'Enter: OK / accept' },
    { label: '↶', action: 'undo', title: 'Undo (Ctrl+Z)' },
    { label: '↷', action: 'redo', title: 'Redo (Ctrl+Y)' },
    { label: 'Del', action: 'delete', title: 'Delete' },
    { sep: true },
    { label: 'Ctrl', modifier: 'Control', title: 'Ctrl for the next click (double-tap to lock), for multi-select' },
    { label: 'Shift', modifier: 'Shift', title: 'Shift for the next click (double-tap to lock)' },
    { sep: true },
    { label: 'S', action: 'shortcutbar', title: 'Shortcut bar (S) at the cursor' },
    { label: '⌖', action: 'zoomfit', title: 'Zoom to fit (F)' },
    { label: 'Views', ui: 'views', title: 'Standard views' },
    { label: '🖥', ui: 'screens', title: 'Screens: choose which PC monitor to show' },
    { sep: true },
    { label: '123', ui: 'numpad', title: 'Number pad for dimensions' },
    { label: '⌨', ui: 'keyboard', title: 'Full on-screen keyboard' },
    { label: '🔍', ui: 'local', title: 'Magnify mode: fingers pan/zoom this iPad view instead of the model' },
    { label: '⚙', ui: 'settings', title: 'Settings' },
];

export const VIEWS_MENU = [
    { label: 'Normal To', action: 'normalto' },
    { label: 'Isometric', action: 'iso' },
    { label: 'Front', action: 'front' },
    { label: 'Back', action: 'back' },
    { label: 'Top', action: 'top' },
    { label: 'Bottom', action: 'bottom' },
    { label: 'Left', action: 'left' },
    { label: 'Right', action: 'right' },
    { label: 'View selector', action: 'viewselector' },
    { label: 'Rebuild', action: 'rebuild' },
    { label: 'Save', action: 'save' },
];

// Number pad: SolidWorks accepts units and equations in dimension fields.
// Shown by itself while the PC is locked, for the Windows PIN.
export const PINPAD = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9'],
    [{ label: '⌫', keys: 'Backspace' }, '0', { label: '↵', keys: 'Enter' }],
];

export const NUMPAD = [
    ['7', '8', '9', { label: '⌫', keys: 'Backspace' }],
    ['4', '5', '6', { label: '−', text: '-' }],
    ['1', '2', '3', { label: '+', text: '+' }],
    ['0', '.', { label: '×', text: '*' }, { label: '÷', text: '/' }],
    [{ label: 'mm', text: 'mm' }, { label: 'in', text: 'in' }, { label: '°', text: 'deg' }, { label: '=', text: '=' }],
    [{ label: '←', keys: 'Left' }, { label: '→', keys: 'Right' }, { label: 'Tab', keys: 'Tab' }, { label: '↵', keys: 'Enter', wide: true }],
];
