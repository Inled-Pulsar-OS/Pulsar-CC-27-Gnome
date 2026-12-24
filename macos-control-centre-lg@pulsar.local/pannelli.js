import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Cairo from 'gi://cairo';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {jiggle} from './jiggle.js';

const NONE = Gio.DBusCallFlags.NONE;
const EASE = Clutter.AnimationMode.EASE_OUT_QUAD;

/* The pull of a block dragged in the editor (the "trascinami" of the GTK demo,
 * here for the Control Centre). It follows the SPEED of the hand, like the
 * slider does, not the distance: drag and hold still and the block goes back to
 * its normal shape under the finger.
 *   DRAG_SPEED_FULL  hand speed (px/s) that reaches the full stretch
 *   DRAG_STRETCH     extra scale along the movement at full speed
 *   DRAG_CROSS       how much the other axis gives in (0 = none)
 *   DRAG_UP/DRAG_DOWN how fast the stretch follows a speed up / a stop
 *   RELEASE_JIGGLE   amplitude of the wobble when you let go */
const DRAG_SPEED_FULL = 1100;
const DRAG_STRETCH = 0.18;
const DRAG_CROSS = 0.35;
const DRAG_UP = 0.55;
const DRAG_DOWN = 0.28;
const RELEASE_JIGGLE = 0.07;

function warn(msg) {
    try { console.warn(`macos-cc: ${msg}`); } catch (e) {}
}
function fail(e, where) {
    try { console.error(`macos-cc: ${where}: ${e && (e.message || e)}`); } catch (e2) {}
}

/* ---------- keep the theme logout prompt out of the way ----------
 * pulsaros-global-menu answers every colour-scheme change with a modal that
 * logs the session out after six seconds ("Se cerrará la sesión en 6
 * segundos"). Toggling dark mode from the Control Centre would then both hide
 * the icon animation behind that modal and, six seconds later, actually log
 * the user out. The modal is created only from the interactive path of its
 * theme sync, so that path is made non-interactive (its own non-interactive
 * calls are untouched) while this extension is enabled. Reloading the shell
 * restores the original behaviour.
 *
 * Nothing else of that extension is disabled: the sync itself still runs, so
 * the MacTahoe themes keep following the colour scheme — just without the
 * countdown. */
const THEME_UUID = 'pulsaros-global-menu@inled.es';

function themeExtension() {
    try {
        const info = Main.extensionManager.lookup(THEME_UUID);
        const ext = info && (info.stateObj || info.extension);
        if (ext && typeof ext._syncThemes === 'function' && ext._ifaceSettings)
            return ext;
    } catch (e) {}
    return null;
}

// Any dialog left behind (e.g. a prompt opened before this ran) is cancelled.
function closeThemePrompt(ext) {
    const p = ext && ext._activeThemePrompt;
    if (!p)
        return;
    try { p._cleanup(); } catch (e) {}
    try { p.close(); } catch (e) {}
    try { ext._activeThemePrompt = null; } catch (e) {}
}

function muteThemePrompt() {
    try {
        const ext = themeExtension();
        if (!ext)
            return;
        closeThemePrompt(ext);
        if (ext._syncThemes.__ccQuiet)
            return;
        const orig = ext._syncThemes;
        // Their sync reloads the shell theme and can fail (a third party may
        // be broken while the theme changes); contain that so it never escapes
        // into the colour-scheme signal.
        const quiet = (_interactive = false) => {
            try {
                orig(false);
            } catch (e) {
                fail(e, 'theme sync');
            }
        };
        quiet.__ccQuiet = true;
        ext._syncThemes = quiet;
    } catch (e) {
        fail(e, 'muteThemePrompt');
    }
}

function delay(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function dbusCall(bus, name, path, iface, method, params) {
    return new Promise((resolve, reject) => {
        bus.call(name, path, iface, method, params || null, null, NONE, -1, null, (c, res) => {
            try { resolve(c.call_finish(res)); } catch (e) { reject(e); }
        });
    });
}

// Read a single D-Bus property. The reply is of type '(v)' and GLib's
// deepUnpack() leaves the inner variant wrapped, so unwrap it explicitly.
function propGet(bus, name, path, iface, prop) {
    return dbusCall(bus, name, path, 'org.freedesktop.DBus.Properties', 'Get',
        new GLib.Variant('(ss)', [iface, prop]))
        .then(v => v.get_child_value(0).get_variant().unpack());
}

function decodeSs(ssid) {
    if (ssid == null) return '';
    if (typeof ssid === 'string') return ssid;
    // D-Bus 'ay' (a byte array) arrives as a plain Array or a Uint8Array,
    // depending on how the variant was unpacked. SSIDs are UTF-8.
    if (Array.isArray(ssid) || ArrayBuffer.isView(ssid)) {
        try { return new TextDecoder('utf-8', {fatal: false}).decode(ssid); } catch (e) {}
        let s = '';
        for (let i = 0; i < ssid.length; i++) s += String.fromCharCode(ssid[i]);
        return s;
    }
    return String(ssid);
}

// GLib.Variant.unpack() only unwraps ONE level: a D-Bus reply like '(ao)' or
// '(a{sv})' comes back as [GLib.Variant], and the values inside an 'a{sv}'
// dictionary stay Variants too. 'deepUnpack' resolves the outer containers but
// still leaves each dictionary VALUE as a Variant, so a small helper is needed
// to read a single property out of a property dictionary.
function pget(dict, key, fallback) {
    if (!dict) return fallback;
    const v = dict[key];
    if (v == null) return fallback;
    try {
        if (typeof v.deepUnpack === 'function') return v.deepUnpack();
        if (typeof v.unpack === 'function') return v.unpack();
    } catch (e) {}
    return v;
}

function mkRow(iconName, label, right, chipClass, glyph) {
    const row = new St.BoxLayout({style_class: 'mac-panel-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    if (glyph || iconName) {
        try {
            // An animated glyph (see makeGlyph) replaces the plain St.Icon when
            // the row has a micro-animation of its own.
            const ic = glyph ? glyph.actor
                : new St.Icon({icon_name: iconName, style_class: 'mac-panel-icon', y_align: Clutter.ActorAlign.CENTER});
            if (chipClass) {
                const chip = new St.Bin({style_class: 'mac-panel-chip ' + chipClass, child: ic,
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                row.add_child(chip);
            } else {
                row.add_child(ic);
            }
        } catch (e) {}
    }
    const lab = new St.Label({text: String(label ?? ''), style_class: 'mac-panel-label', x_expand: true, reactive: false, can_focus: false});
    try { lab.clutter_text.ellipsize = Pango.EllipsizeMode.END; } catch (e) {}
    row.add_child(lab);
    if (right) {
        if (right instanceof St.Widget) row.add_child(right);
        else row.add_child(new St.Label({text: String(right), style_class: 'mac-panel-sub'}));
    }
    return row;
}

/* macOS-style switch: a pill track plus a knob child that slides on toggle.
 * (St.Switch does not exist in this GNOME build, so we build it by hand.)
 * PulsarOS graphics: unchanged original widget. */
const SWITCH_W = 40, SWITCH_KNOB = 18, SWITCH_PAD = 2;
function mkSwitch(on, onChange) {
    const track = new St.Button({
        toggle_mode: true, checked: !!on, style_class: 'mac-switch',
        x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER, can_focus: true,
    });
    const knob = new St.Widget({
        style_class: 'mac-switch-knob', y: SWITCH_PAD,
        x: on ? (SWITCH_W - SWITCH_KNOB - SWITCH_PAD) : SWITCH_PAD,
    });
    track.add_child(knob);
    const place = (animate) => {
        const tx = track.checked ? (SWITCH_W - SWITCH_KNOB - SWITCH_PAD) : SWITCH_PAD;
        if (animate) knob.ease({x: tx, duration: 160, mode: EASE});
        else knob.x = tx;
    };
    track.connect('notify::checked', () => {
        place(true);
        try { onChange && onChange(track.checked); } catch (e) {}
    });
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { place(false); return GLib.SOURCE_REMOVE; });
    return track;
}

/* Liquid-glass capsule drawn in Cairo, like range_draw_glass of the GTK
 * patch: a translucent body (optional), two narrow reflections just inside
 * the top and bottom edges (the "bloom"), and an optional dark rim. The
 * slider capsule keeps body/border/shadow in CSS and only gets the blooms;
 * the pressed switch knob gets the whole glass. */
function _jellyCapsulePath(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}
function mkJellyGlassArt(w, h, opts = {}) {
    const body = !!opts.body;
    const rim = !!opts.rim;
    const liquid = !!opts.liquid;
    const trackPx = opts.trackPx ?? 6;
    const lc = opts.color ?? [1, 1, 1];
    const area = new St.DrawingArea({
        style_class: 'mac-jelly-art',
        width: w, height: h,
        reactive: false, can_focus: false,
    });
    area.connect('repaint', () => {
        let cr = null;
        try { cr = area.get_context(); } catch (e) { return; }
        try {
            const [sw, sh] = area.get_surface_size();
            if (sw < 4 || sh < 4) {
                cr.$dispose();
                return;
            }
            if (body) {
                cr.save();
                _jellyCapsulePath(cr, 0, 0, sw, sh, Math.min(sw, sh) * 0.48);
                cr.clip();
                cr.setSourceRGBA(1, 1, 1, 0.11);
                cr.paint();
                cr.restore();
            }
            // Bloom bands live strictly inside the pill, inset like the patch.
            const inset = Math.max(1.6, Math.min(4.0, sh * 0.11));
            const band = Math.max(2.0, sh * 0.20);
            cr.save();
            _jellyCapsulePath(cr, inset, inset, sw - inset * 2, sh - inset * 2,
                Math.min(sw, sh) * 0.48);
            cr.clip();
            let g = new Cairo.LinearGradient(0, inset, 0, inset + band);
            g.addColorStopRGBA(0.0, 1, 1, 1, 0.52);
            g.addColorStopRGBA(0.45, 1, 1, 1, 0.14);
            g.addColorStopRGBA(1.0, 1, 1, 1, 0.0);
            cr.rectangle(0, inset, sw, band);
            cr.setSource(g);
            cr.fill();
            g = new Cairo.LinearGradient(0, sh - inset - band, 0, sh - inset);
            g.addColorStopRGBA(0.0, 1, 1, 1, 0.0);
            g.addColorStopRGBA(0.55, 1, 1, 1, 0.10);
            g.addColorStopRGBA(1.0, 1, 1, 1, 0.46);
            cr.rectangle(0, sh - inset - band, sw, band);
            cr.setSource(g);
            cr.fill();
            cr.restore();
            if (liquid) {
                // The slider line inside the capsule: the same 80x52 liquid as
                // the GTK patch _gtk_pulsar_draw_glass_liquid, in white. It
                // makes the active line flare in a V at the left rim and end
                // in a thick round bar inside the glass. Clipped inset 2px.
                cr.save();
                const li = 2;
                _jellyCapsulePath(cr, li, li, sw - li * 2, sh - li * 2,
                    Math.min(sw - li * 2, sh - li * 2) * 0.48);
                cr.clip();
                cr.translate(li, li);
                const lw2 = sw - li * 2, lh2 = sh - li * 2;
                cr.scale(lw2 / 80, lh2 / 52);
                const bar = Math.max(5, Math.min(26, trackPx * 52 / lh2));
                const mouth = Math.max(18, bar * 1.6);
                const bt = 26 - bar / 2, bb = 26 + bar / 2;
                const mt = 26 - mouth / 2, mb = 26 + mouth / 2;
                const path = () => {
                    cr.newPath();
                    cr.moveTo(0, mt);
                    cr.curveTo(2, mt, 11, bt, 14, bt);
                    cr.lineTo(46, bt);
                    cr.arc(46, 26, bar / 2, -Math.PI / 2, Math.PI / 2);
                    cr.lineTo(14, bb);
                    cr.curveTo(11, bb, 2, mb, 0, mb);
                    cr.closePath();
                };
                try {
                    cr.setSourceRGBA(lc[0], lc[1], lc[2], 0.20);
                    path();
                    cr.setLineWidth(3.2);
                    cr.stroke();
                } catch (e) {}
                cr.setSourceRGBA(lc[0], lc[1], lc[2], 0.96);
                path();
                cr.fill();
                cr.restore();
            }
            if (rim) {
                cr.save();
                const lw = Math.max(1.2, Math.min(1.6, Math.min(sw, sh) * 0.10));
                _jellyCapsulePath(cr, lw / 2, lw / 2, sw - lw, sh - lw,
                    Math.min(sw, sh) * 0.48);
                cr.setSourceRGBA(0.07, 0.07, 0.07, 0.55);
                cr.setLineWidth(lw);
                cr.stroke();
                cr.restore();
            }
        } catch (e) {}
        try { cr.$dispose(); } catch (e) {}
    });
    return area;
}

/* Mac graphic style switch: same physics as the Pulsar jelly demo toggle
 * (GTK switch), at the size of the macOS 26 reference (56x24 track, 33x20
 * white pill knob): spring scale 1.20 x 1.32 on press (k=700, c=8), speed
 * squash while swiping (1.18+s, 1.32-s*0.62, k=820, c=10), back to 1 with
 * k=620, c=11. The knob can be swiped across the track like the GTK switch
 * and turns into a liquid-glass lens while held. */
const JSWITCH_W = 56, JSWITCH_H = 24, JSWITCH_KNOB_W = 33, JSWITCH_KNOB_H = 20, JSWITCH_PAD = 2;
function mkJellySwitch(on, onChange) {
    const track = new St.Button({
        toggle_mode: true, checked: !!on, style_class: 'mac-switch',
        x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER, can_focus: true,
    });
    const knob = new St.Widget({
        style_class: 'mac-switch-knob',
        width: JSWITCH_KNOB_W, height: JSWITCH_KNOB_H,
        y: Math.round((JSWITCH_H - JSWITCH_KNOB_H) / 2),
        x: on ? (JSWITCH_W - JSWITCH_KNOB_W - JSWITCH_PAD) : JSWITCH_PAD,
    });
    knob.set_pivot_point(0.5, 0.5);
    track.add_child(knob);
    const syncPseudo = () => {
        try {
            if (track.checked) track.add_style_pseudo_class('checked');
            else track.remove_style_pseudo_class('checked');
        } catch (e) {}
    };
    syncPseudo();
    const place = (animate) => {
        const tx = track.checked ? (JSWITCH_W - JSWITCH_KNOB_W - JSWITCH_PAD) : JSWITCH_PAD;
        try { knob.remove_all_transitions?.(); } catch (e) {}
        if (animate)
            knob.ease({x: tx, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        else
            knob.x = tx;
    };
    /* Real spring, same integrator and constants as the GTK jelly demo. */
    let sx = 1, sy = 1, vx = 0, vy = 0, txS = 1, tyS = 1, sk = 620, sc = 11;
    let springId = 0, lastT = 0;
    let pressed = false, lastPx = null, lastPy = null, lastPT = 0, swipeSpeed = 0, lastMoveT = 0;
    const tick = () => {
        const now = GLib.get_monotonic_time() / 1000;
        let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
        lastT = now;
        if (dt > 0.05) dt = 0.05;
        if (pressed) {
            // Squash proportional to how fast the knob is being swiped (demo).
            let px = lastPx, py = lastPy;
            try { [px, py] = global.get_pointer(); } catch (e) {}
            if (Number.isFinite(px) && Number.isFinite(py)) {
                if (lastPx === null) {
                    lastPx = px; lastPy = py; lastPT = now; lastMoveT = now;
                } else {
                    const d = Math.hypot(px - lastPx, py - lastPy);
                    const dts = (now - lastPT) / 1000;
                    if (dts > 0.0005 && d > 0.2) {
                        const inst = Math.min(d / dts, 4000);
                        const alpha = Math.min(1, Math.max(0, dts / 0.060));
                        swipeSpeed += (inst - swipeSpeed) * alpha;
                        lastPx = px; lastPy = py; lastPT = now; lastMoveT = now;
                    }
                }
                const t = Math.min(swipeSpeed / 1300, 1);
                const s = 0.05 + 0.320 * t;
                if (swipeSpeed > 20)
                    [txS, tyS, sk, sc] = [1.18 + s, 1.32 - s * 0.62, 820, 10];
                else if (now - lastMoveT > 90 && lastMoveT > 0)
                    [txS, tyS, sk, sc] = [1.20, 1.32, 700, 8];
            }
        }
        const n = Math.max(1, Math.min(16, Math.floor(dt / 0.004) + 1));
        const hstep = dt / n;
        for (let i = 0; i < n; i++) {
            vx += (-sk * (sx - txS) - sc * vx) * hstep;
            vy += (-sk * (sy - tyS) - sc * vy) * hstep;
            sx += vx * hstep;
            sy += vy * hstep;
        }
        try { knob.scale_x = sx; knob.scale_y = sy; } catch (e) {}
        if (!pressed && Math.abs(sx - txS) < 0.0015 && Math.abs(vx) < 0.01 &&
            Math.abs(sy - tyS) < 0.0015 && Math.abs(vy) < 0.01) {
            sx = txS; sy = tyS; vx = vy = 0;
            try { knob.scale_x = sx; knob.scale_y = sy; } catch (e) {}
            springId = 0;
            lastT = 0;
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    };
    const spring = (nx, ny, k, c) => {
        txS = nx; tyS = ny; sk = k; sc = c;
        if (!springId)
            springId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, tick);
    };
    const setPressed = (on) => {
        on = !!on;
        if (pressed === on) return;
        pressed = on;
        lastPx = null; lastPy = null; lastPT = 0; swipeSpeed = 0; lastMoveT = 0;
        try {
            if (pressed) knob.add_style_class_name('mac-pressed');
            else knob.remove_style_class_name('mac-pressed');
        } catch (e) {}
        if (pressed)
            spring(1.20, 1.32, 700, 8);
        else
            spring(1, 1, 620, 11);
    };
    track.connect('notify::checked', () => {
        syncPseudo();
        place(true);
        try { onChange && onChange(track.checked); } catch (e) {}
    });
    /* Swipe / press like the GTK switch: the knob follows the pointer across
     * the track while the button is held and the release picks the side. The
     * press is taken on the stage before the button's own gesture sees it, so
     * no click gesture can stay grabbed or half-pressed; a tap toggles checked
     * here as well. */
    const maxKnobX = JSWITCH_W - JSWITCH_KNOB_W - JSWITCH_PAD;
    let dragStartX = 0, dragStartKnobX = 0, dragMoved = false;
    const hitTrack = (ex, ey) => {
        // Same pick the editor uses: the actor under the pointer is the switch
        // (or one of its ancestors), so layout, scale and transforms do not
        // matter. A bounding-box check is kept as a fallback.
        try {
            const a = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, ex, ey);
            for (let n = a; n; n = n.get_parent()) {
                if (n === track)
                    return true;
                if (n === global.stage)
                    break;
            }
        } catch (e) {}
        try {
            const [tx, ty] = track.get_transformed_position();
            const [tw, th] = track.get_transformed_size();
            if (tw > 1 && th > 1 &&
                ex >= tx - 2 && ex <= tx + tw + 2 && ey >= ty - 4 && ey <= ty + th + 4)
                return true;
        } catch (e) {}
        return false;
    };
    const onStageEvent = (actor, event) => {
        const type = event.type();
        if (!pressed) {
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            let ex = 0, ey = 0;
            try { [ex, ey] = event.get_coords(); } catch (e) { return Clutter.EVENT_PROPAGATE; }
            if (!Number.isFinite(ex) || !Number.isFinite(ey))
                return Clutter.EVENT_PROPAGATE;
            if (type === Clutter.EventType.BUTTON_PRESS) {
                let button = 1;
                try { button = event.get_button(); } catch (e) {}
                if (button !== 1) return Clutter.EVENT_PROPAGATE;
            }
            if (!hitTrack(ex, ey))
                return Clutter.EVENT_PROPAGATE;
            try { track.grab_key_focus?.(); } catch (e) {}
            try { knob.remove_all_transitions?.(); } catch (e) {}
            dragStartX = ex;
            dragStartKnobX = knob.x;
            dragMoved = false;
            setPressed(true);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            let ex = 0;
            try { [ex] = event.get_coords(); } catch (e) {}
            if (!Number.isFinite(ex)) return Clutter.EVENT_STOP;
            const dx = ex - dragStartX;
            if (Math.abs(dx) > 3) dragMoved = true;
            if (dragMoved) {
                let nx = dragStartKnobX + dx;
                if (nx < 0) nx = 0;
                if (nx > maxKnobX) nx = maxKnobX;
                try { knob.x = Math.round(nx); } catch (e) {}
            }
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            const want = dragMoved
                ? (knob.x + JSWITCH_KNOB_W / 2) > JSWITCH_W / 2
                : !track.checked;
            setPressed(false);
            if (want !== !!track.checked) {
                try { track.checked = want; } catch (e) {}
            }
            place(true);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    };
    let stageId = 0;
    try {
        stageId = global.stage.connect('captured-event', onStageEvent);
        track.connect('destroy', () => {
            if (stageId) { try { global.stage.disconnect(stageId); } catch (e) {} stageId = 0; }
            if (springId) { try { GLib.source_remove(springId); } catch (e) {} springId = 0; }
        });
    } catch (e) {}
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { place(false); return GLib.SOURCE_REMOVE; });
    return track;
}

/* Accent liquid of the slider capsule, the same shape the GTK patch draws in
 * _gtk_pulsar_draw_glass_liquid(): a bar as thick as the trough, a V flare on
 * the left edge and a round end. Cairo, so it works at any size. */
function mkJellyLiquid(w, h) {
    const area = new St.DrawingArea({
        style_class: 'mac-slider-liquid',
        width: w, height: h,
        reactive: false, can_focus: false,
    });
    area.connect('repaint', () => {
        let cr = null;
        try { cr = area.get_context(); } catch (e) { return; }
        try {
            const [sw, sh] = area.get_surface_size();
            if (sw < 4 || sh < 4) {
                cr.$dispose();
                return;
            }
            // Clip to the capsule outline (radius 0.48 of the short side).
            const r = Math.min(sw, sh) * 0.48;
            cr.newPath();
            cr.arc(sw - r, r, r, -Math.PI / 2, 0);
            cr.arc(sw - r, sh - r, r, 0, Math.PI / 2);
            cr.arc(r, sh - r, r, Math.PI / 2, Math.PI);
            cr.arc(r, r, r, Math.PI, 1.5 * Math.PI);
            cr.closePath();
            cr.clip();
            cr.save();
            cr.scale(sw / 80, sh / 52);
            const track = 8.0;   // trough 6px + its 2px margin
            const bar = Math.max(5, Math.min(26, track * 52 / sh));
            const mouth = Math.max(18, bar * 1.6);
            const bt = 26 - bar / 2, bb = 26 + bar / 2;
            const mt = 26 - mouth / 2, mb = 26 + mouth / 2;
            const path = () => {
                cr.newPath();
                cr.moveTo(0, mt);
                cr.curveTo(2, mt, 11, bt, 14, bt);
                cr.lineTo(46, bt);
                cr.arc(46, 26, bar / 2, -Math.PI / 2, Math.PI / 2);
                cr.lineTo(14, bb);
                cr.curveTo(11, bb, 2, mb, 0, mb);
                cr.closePath();
            };
            // Soft glow (blurred copy in the patch) under the crisp bar.
            try {
                cr.setSourceRGBA(0, 0.5255, 0.9922, 0.22);
                path();
                cr.setLineWidth(3.2);
                cr.stroke();
            } catch (e) {}
            cr.setSourceRGBA(0, 0.5255, 0.9922, 1.0);
            path();
            cr.fill();
            cr.restore();
        } catch (e) {}
        try { cr.$dispose(); } catch (e) {}
    });
    return area;
}

/* Pulsar jelly slider knob: a white pill like the GTK scale of the jelly demo,
 * visible only while the pointer is over its tile (or while dragged). On press
 * it grows and stretches with the exact spring physics of the demo: k=620,
 * c=12; +20%/+8% base growth, up to +32% along the drag speed, and a glass
 * capsule behind it (40x34, k=280, c=11, initial velocity 22). */
const jellySliders = [];
function syncJellyHover(ptr, editMode) {
    for (const s of jellySliders) {
        try {
            if (!s || (s.is_destroyed && s.is_destroyed) || !s._macJellySetHover)
                continue;
            const owner = s._macJellyOwner || s._macJellyWrap || s;
            if (owner && owner.is_destroyed && owner.is_destroyed)
                continue;
            let on = false;
            if (ptr && !editMode && owner.mapped && owner.get_transformed_size) {
                const [x, y] = ptr;
                const [tx, ty] = owner.get_transformed_position();
                const [tw, th] = owner.get_transformed_size();
                on = tw > 10 && x >= tx && x <= tx + tw && y >= ty && y <= ty + th;
            }
            if (s._macJellyAlwaysShow)
                on = true;
            s._macJellySetHover(on);
        } catch (e) {}
    }
}
function installJellyKnob(slider, opts = {}) {
    if (!slider)
        return null;
    if (slider._macJellyKnob)
        return slider._macJellyKnob;
    const w = opts.width ?? 24;
    const h = opts.height ?? 16;
    const gw = opts.glassW ?? 36;
    const gh = opts.glassH ?? 30;
    const parent = slider.get_parent();
    if (!parent)
        return null;
    const wrap = new St.Widget({
        layout_manager: new Clutter.FixedLayout(),
        style_class: 'mac-jelly-wrap',
        x_expand: true,
        reactive: false,
        can_focus: false,
    });
    if (opts.verticalExpand)
        wrap.y_expand = true;
    const glass = new St.Widget({
        style_class: 'mac-slider-glass',
        layout_manager: new Clutter.FixedLayout(),
        width: gw, height: gh,
        reactive: false, can_focus: false,
    });
    glass.set_pivot_point(0.5, 0.5);
    glass.opacity = 0;
    // Top/bottom reflections drawn in Cairo inside the capsule (CSS paints
    // the body, the dark rim and the shadow).
    const bloom = mkJellyGlassArt(gw, gh, {body: false, rim: false, liquid: true, trackPx: 6, color: [1, 1, 1]});
    bloom.set_position(0, 0);
    glass.add_child(bloom);
    const knob = new St.Widget({
        style_class: 'mac-slider-knob',
        width: w, height: h,
        reactive: false, can_focus: false,
    });
    knob.set_pivot_point(0.5, 0.5);
    knob.opacity = 0;
    try {
        const idx = parent.get_children().indexOf(slider);
        parent.remove_child(slider);
        parent.insert_child_at_index(wrap, idx >= 0 ? idx : -1);
        wrap.add_child(slider);
        wrap.add_child(glass);
        wrap.add_child(knob);
    } catch (e) { return null; }
    try { slider.add_style_class_name('mac-jelly-slider'); } catch (e) {}
    slider._macJellyKnob = knob;
    slider._macJellyGlass = glass;
    slider._macJellyWrap = wrap;
    slider._macJellyOwner = opts.owner || null;
    slider._macJellyAlwaysShow = !!opts.alwaysShow;
    jellySliders.push(slider);
    let hover = false;
    let dragging = false;
    const setVis = () => {
        try {
            // At rest nothing; on hover the small white pill; while pressed /
            // dragged the pill turns into the liquid-glass capsule with the
            // V-shaped active line (same swap as the GTK jelly demo).
            const showGlass = dragging || slider._macJellyAlwaysShow;
            glass.opacity = showGlass ? 255 : 0;
            knob.opacity = (hover || slider._macJellyAlwaysShow) && !dragging ? 255 : 0;
        } catch (e) {}
    };
    slider._macJellySetHover = (on) => {
        on = !!on;
        if (hover === on) return;
        hover = on;
        setVis();
    };
    let awCache = 0;
    const sync = () => {
        try {
            let aw = 0, ah = 0;
            if (wrap.allocation) {
                aw = wrap.allocation.get_width();
                ah = wrap.allocation.get_height();
            }
            if (!(aw > 0)) aw = wrap.width || 0;
            if (!(aw > 0)) return;
            if (!(ah > 0)) ah = opts.height0 ?? 20;
            awCache = aw;
            if (slider.width !== aw || slider.height !== ah)
                slider.set_size(aw, ah);
            const v = Math.max(0, Math.min(1, Number.isFinite(slider.value) ? slider.value : 0));
            const kx = Math.max(0, Math.min(aw - w, v * aw - w / 2));
            knob.set_position(Math.round(kx), Math.round((ah - h) / 2));
            glass.set_position(Math.round(kx + w / 2 - gw / 2), Math.round((ah - gh) / 2));
        } catch (e) {}
    };
    slider._macSyncKnob = sync;
    try { wrap.connect('notify::allocation', sync); } catch (e) {}
    let sx = 1, sy = 1, vx = 0, vy = 0, tx = 1, ty = 1, sk = 620, sc = 12;
    let gt = 0, gv = 0, vel = 0;
    let springId = 0, lastT = 0;
    const tick = () => {
        const now = GLib.get_monotonic_time() / 1000;
        let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
        lastT = now;
        if (dt > 0.05) dt = 0.05;
        if (dragging) {
            // Speed decays while the pointer stops or leaves the slider, so the
            // stretch goes back to the plain pressed shape instead of staying
            // stretched forever after the last value change.
            vel *= Math.exp(-dt / 0.080);
            if (vel < 1) vel = 0;
            const t = Math.min(vel / 1800, 1);
            const stretch = 0.32 * t;
            tx = 1 + 0.20 + stretch;
            ty = 1 + 0.08 - stretch * 0.72;
            sk = 620; sc = 12;
        } else {
            vel = 0;
        }
        const n = Math.max(1, Math.min(16, Math.floor(dt / 0.004) + 1));
        const hstep = dt / n;
        for (let i = 0; i < n; i++) {
            vx += (-sk * (sx - tx) - sc * vx) * hstep;
            vy += (-sk * (sy - ty) - sc * vy) * hstep;
            sx += vx * hstep;
            sy += vy * hstep;
            if (dragging) {
                gv += ((1 - gt) * 280 - gv * 11) * hstep;
                gt += gv * hstep;
            }
        }
        try {
            knob.scale_x = sx;
            knob.scale_y = sy;
            // The glass capsule grows with its own spring and squashes with the
            // same scale as the handle, like the C patch does.
            const gs = dragging ? (0.86 + 0.14 * gt) : 1;
            glass.scale_x = gs * sx;
            glass.scale_y = gs * sy;
        } catch (e) {}
        const settled = Math.abs(sx - tx) < 0.0015 && Math.abs(vx) < 0.01 &&
            Math.abs(sy - ty) < 0.0015 && Math.abs(vy) < 0.01;
        if (settled && !dragging) {
            sx = tx; sy = ty; vx = vy = 0;
            try {
                knob.scale_x = sx; knob.scale_y = sy;
                glass.scale_x = sx; glass.scale_y = sy;
            } catch (e) {}
            springId = 0;
            lastT = 0;
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    };
    const kick = () => {
        if (!springId)
            springId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, tick);
    };
    const target = (nx, ny, k, c) => {
        tx = nx; ty = ny; sk = k; sc = c;
        kick();
    };
    let lastV = Number.isFinite(slider.value) ? slider.value : 0;
    let lastTdrag = GLib.get_monotonic_time() / 1000;
    slider.connect('notify::value', () => {
        sync();
        const v = Number.isFinite(slider.value) ? slider.value : 0;
        const now = GLib.get_monotonic_time() / 1000;
        if (dragging) {
            const dt = (now - lastTdrag) / 1000;
            if (dt > 0.0005) {
                const aw = awCache || (wrap.allocation ? wrap.allocation.get_width() : 0) || 120;
                const speed = Math.min(Math.abs(v - lastV) * aw / dt, 4000);
                const alpha = Math.min(1, Math.max(0, 1 - Math.exp(-dt / 0.060)));
                vel += (speed - vel) * alpha;
            }
        }
        lastV = v;
        lastTdrag = now;
    });
    slider.connect('notify::allocation', sync);
    slider.connect('drag-begin', () => {
        dragging = true;
        hover = true;
        vel = 0;
        lastV = Number.isFinite(slider.value) ? slider.value : 0;
        lastTdrag = GLib.get_monotonic_time() / 1000;
        gt = 0;
        gv = 22;
        setVis();
        target(1.20, 1.08, 620, 12);
    });
    slider.connect('drag-end', () => {
        dragging = false;
        vel = 0;
        setVis();
        try { glass.opacity = 0; } catch (e) {}
        target(1, 1, 620, 12);
    });
    sync();
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        sync();
        return GLib.SOURCE_REMOVE;
    });
    return knob;
}

/* Removes the jelly knob and puts the stock Slider back in its parent, so the
 * PulsarOS graphics get the original slider back. */
function uninstallJellyKnob(slider) {
    if (!slider)
        return;
    const wrap = slider._macJellyWrap;
    const knob = slider._macJellyKnob;
    const glass = slider._macJellyGlass;
    const ji = jellySliders.indexOf(slider);
    if (ji >= 0) jellySliders.splice(ji, 1);
    try { slider.remove_style_class_name('mac-jelly-slider'); } catch (e) {}
    if (!wrap) {
        try { slider.remove_style_class_name('mac-jelly-slider'); } catch (e) {}
        return;
    }
    try {
        const parent = wrap.get_parent();
        if (parent) {
            const idx = parent.get_children().indexOf(wrap);
            parent.remove_child(slider);
            parent.insert_child_at_index(slider, idx >= 0 ? idx : -1);
            parent.remove_child(wrap);
        }
    } catch (e) {}
    try { knob && knob.destroy(); } catch (e) {}
    try { glass && glass.destroy(); } catch (e) {}
    try { wrap.destroy(); } catch (e) {}
    try { slider.set_size(-1, -1); } catch (e) {}
    try {
        delete slider._macJellyKnob;
        delete slider._macJellyWrap;
        delete slider._macJellyGlass;
        delete slider._macJellyAlwaysShow;
        delete slider._macSyncKnob;
    } catch (e) {}
}

/* ==================== icon micro-animations (glyphs) ====================
 * A glyph is a stack of St.Icon layers split out of ONE SVG. The split files
 * live in the icons folder (wifi-1..3, sun-dome/sun-rays/sun-line,
 * speaker-body/speaker-wave1..3) and, stacked at the same position, redraw the
 * original artwork pixel for pixel — what changes is that the single parts can
 * now move on their own: the sun sinks behind its horizon, the wifi arcs light
 * up one after the other, the speaker waves ripple, the moon tilts, the
 * contrast knob spins.
 *
 * Layers are anchored with a FixedLayout at 0,0 (a BinLayout re-centres
 * fixed-size children on some Clutter versions, which would move every part),
 * so they overlay exactly whatever the instance size is.
 *
 * Only paint-only properties are animated (opacity / translation / scale /
 * rotation): nothing is ever re-allocated, so St never runs a layout pass and
 * Liquid Glass never rebuilds the glass of the tile underneath — which is what
 * made the panel animations stutter before.
 */
const GLYPH_LAYERS = {
    wifi:     ['wifi-1', 'wifi-2', 'wifi-3'],       // inner arc -> outer arc
    sun:      ['sun-dome', 'sun-rays', 'sun-line'], // the half sun, its rays, the horizon
    speaker:  ['speaker-body', 'speaker-wave1', 'speaker-wave2', 'speaker-wave3'],
    moon:     ['moon'],
    contrast: ['contrast'],
};

// Position of the parts inside the original 24x24 viewBox (measured on the
// SVGs), in viewBox units so a glyph can be built at any size.
const WIFI_PIVOT = [12 / 24, 19.5 / 24]; // the wifi arcs radiate from the bottom centre
const SUN_CLIP = 17.66 / 24;             // top edge of the horizon bar
const SUN_SINK = 7.6;                    // how far the sun sinks, in viewBox units
// Where the moon comes to rest above the horizon. Its ink, at MOON_SCALE, is
// 5.7..16.3px tall in a 22px box while the clipping horizon sits at 16.2px: at
// +1.0 the bottom of the crescent fell INTO the clip and the horizon bar drew
// over it, so night light ON showed a moon with a chopped, flat bottom (the
// "broken circle" seen when the sunset animation settles). Resting it 1.5px
// higher keeps the whole crescent above the line.
const MOON_REST = -1.7;                  // where the moon sits, above the horizon
const MOON_SINK = 11.0;                  // where the moon waits, below the horizon
const MOON_SCALE = 0.56;                 // the moon artwork is bigger than the sun
const A_OUT = Clutter.AnimationMode.EASE_OUT_QUAD;
const A_SOFT = Clutter.AnimationMode.EASE_OUT_SINE;
const A_BACK = Clutter.AnimationMode.EASE_OUT_BACK;
const A_IN = Clutter.AnimationMode.EASE_IN_QUAD;

// `set(state, animate)` never re-plays when the state has not really changed,
// so the many `_refresh()` calls of extension.js are harmless.
function makeGlyph(kind, size, h, cls = 'mac-icon') {
    const anims = () => {
        try { return !!(h.getAnim && h.getAnim().enabled); } catch (e) { return false; }
    };
    const u = n => n * size / 24;   // viewBox units -> px

    const box = new St.Widget({
        name: `mac-glyph-${kind}`,   // findable in the tree while debugging
        style_class: cls,
        layout_manager: new Clutter.FixedLayout(),
        width: size,
        height: size,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        reactive: false,
        can_focus: false,
    });
    const part = (name, parent = box) => {
        const ic = new St.Icon({name: `layer-${name}`, gicon: h.symbol(name), icon_size: size, reactive: false, can_focus: false});
        ic.set_position(0, 0);
        ic.set_pivot_point(0.5, 0.5);
        parent.add_child(ic);
        return ic;
    };

    /* Settling guard.
     * The glyphs are animated with Clutter transitions. A transition that is
     * replaced (rapid toggles, menu closing while the sunset plays, a state
     * change coming back from D-Bus) used to be able to leave a layer at a
     * half-way opacity/offset: the sun stayed sunk, the moon sat inside the
     * horizon clip (a visibly "broken" crescent), the wifi arcs stayed dim.
     * Every animated branch now schedules an exact snap to its final state
     * `after(duration, ...)`; a newer animation cancels the pending snap, and
     * the snap itself only runs for the state that is still current.
     */
    let pending = 0;
    const after = (ms, fn) => {
        if (pending) {
            try { GLib.source_remove(pending); } catch (e) {}
            pending = 0;
        }
        pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            pending = 0;
            try { fn(); } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
    };

    const g = {kind, actor: box, set: () => {}, pulse: () => {}};

    if (kind === 'wifi') {
        const arcs = GLYPH_LAYERS.wifi.map(n => part(n));
        for (const a of arcs)
            a.set_pivot_point(WIFI_PIVOT[0], WIFI_PIVOT[1]);
        const OFF = 110;   // wifi off: the arcs stay, just dimmed
        const snap = state => {
            for (const a of arcs) {
                a.remove_all_transitions();
                a.scale_x = 1;
                a.scale_y = 1;
                a.opacity = state ? 255 : OFF;
            }
        };
        let on = null;
        g.set = (state, animate) => {
            state = !!state;
            if (state === on)
                return;
            on = state;
            // Lighting up: inner arc, then the middle, then the outer one (and
            // the other way round when switching off) — the signal "fills in".
            const seq = state ? arcs : [arcs[2], arcs[1], arcs[0]];
            const live = animate && anims();
            seq.forEach((a, i) => {
                a.remove_all_transitions();
                a.scale_x = 1;
                a.scale_y = 1;
                if (!live) {
                    a.opacity = state ? 255 : OFF;
                    return;
                }
                if (state) {
                    a.opacity = 110;
                    a.scale_x = a.scale_y = 0.55;   // it grows out of the antenna
                    // Opacity and scale want different curves: an overshoot mode
                    // on the opacity dips through 0, so it stays linear-ish.
                    a.ease({opacity: 255, duration: 240, delay: i * 85, mode: A_OUT});
                    a.ease({scale_x: 1, scale_y: 1, duration: 300, delay: i * 85, mode: A_BACK});
                } else {
                    a.ease({opacity: OFF, duration: 220, delay: i * 85, mode: A_SOFT});
                }
            });
            if (live)
                after(300 + (arcs.length - 1) * 85, () => snap(state));
        };
    } else if (kind === 'sun') {
        // The sun (and the moon taking its place) is clipped at the horizon, so
        // it really disappears behind it instead of fading on top of it.
        const clip = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: size,
            height: Math.max(1, Math.round(u(17.66))),
            reactive: false,
        });
        try {
            clip.set_clip_to_allocation(true);
        } catch (e) {
            try { clip.clip_to_allocation = true; } catch (e2) {}
        }
        box.add_child(clip);
        const dome = part('sun-dome', clip);
        const moon = part('moon', clip);
        moon.scale_x = moon.scale_y = MOON_SCALE;
        const rays = part('sun-rays');
        const line = part('sun-line');

        // Night light off -> the sun is up; on -> the sun has set, moon up.
        const rest = state => {
            for (const a of [dome, rays, line, moon])
                a.remove_all_transitions();
            moon.scale_x = moon.scale_y = MOON_SCALE;
            dome.translation_y = state ? u(SUN_SINK) : 0;
            dome.opacity = state ? 0 : 255;
            rays.opacity = state ? 0 : 255;
            line.opacity = 255;
            moon.translation_y = u(state ? MOON_REST : MOON_SINK);
            moon.opacity = state ? 255 : 0;
        };

        let on = null;
        g.set = (state, animate) => {
            state = !!state;
            if (state === on)
                return;
            const first = on === null;
            on = state;
            if (!animate || first || !anims()) {
                rest(state);
                return;
            }
            for (const a of [dome, rays, line]) {
                a.remove_all_transitions();
                a.scale_x = 1;
                a.scale_y = 1;
            }
            moon.remove_all_transitions();
            if (state) {
                // sunset: the sun sinks behind the horizon while the moon rises
                dome.translation_y = 0;
                dome.opacity = 255;
                dome.ease({translation_y: u(SUN_SINK), duration: 640, mode: A_OUT});
                dome.ease({opacity: 0, delay: 400, duration: 240, mode: A_SOFT});
                rays.ease({opacity: 0, delay: 60, duration: 320, mode: A_SOFT});
                moon.translation_y = u(MOON_SINK);
                moon.opacity = 0;
                moon.ease({translation_y: u(MOON_REST), opacity: 255,
                    duration: 460, delay: 240, mode: A_OUT});
            } else {
                // sunrise: the sun climbs back up and the moon sets
                dome.translation_y = u(SUN_SINK);
                dome.opacity = 0;
                dome.ease({translation_y: 0, duration: 640, mode: A_OUT});
                dome.ease({opacity: 255, duration: 220, mode: A_SOFT});
                rays.ease({opacity: 255, delay: 320, duration: 300, mode: A_SOFT});
                moon.translation_y = u(MOON_REST);
                moon.opacity = 255;
                moon.ease({translation_y: u(MOON_SINK), duration: 460, mode: A_IN});
                moon.ease({opacity: 0, duration: 240, mode: A_SOFT});
            }
            // The sunset/sunrise is the longest animation of the panel: snap
            // everything once it is over instead of trusting the easings.
            after(900, () => rest(state));
        };
    } else if (kind === 'speaker') {
        const body = part('speaker-body');
        const waves = [part('speaker-wave1'), part('speaker-wave2'), part('speaker-wave3')];
        let on = null;
        let lastPulse = 0;
        g.set = (state, animate) => {
            state = !!state;
            if (state === on)
                return;
            on = state;
            const live = animate && anims();
            waves.forEach((w, i) => {
                w.remove_all_transitions();
                w.scale_x = w.scale_y = 1;
                if (live)
                    w.ease({opacity: state ? 255 : 0, duration: 240, delay: i * 70, mode: A_SOFT});
                else
                    w.opacity = state ? 255 : 0;
            });
        };
        // One wave runs through the arcs, from the speaker outwards.
        g.pulse = () => {
            const now = Date.now();
            if (now - lastPulse < 140)   // the slider fires a lot while dragging
                return;
            lastPulse = now;
            const base = on === false ? 0 : 255;
            if (!anims())
                return;
            body.remove_all_transitions();
            body.ease({scale_x: 1.05, scale_y: 1.05, duration: 150, mode: A_OUT,
                onComplete: () => {
                    try { body.ease({scale_x: 1, scale_y: 1, duration: 220, mode: A_SOFT}); } catch (e) {}
                }});
            waves.forEach((w, i) => {
                w.remove_all_transitions();
                w.ease({
                    opacity: 255, scale_x: 1.12, scale_y: 1.12,
                    duration: 170, delay: i * 85, mode: A_OUT,
                    onComplete: () => {
                        try {
                            w.ease({scale_x: 1, scale_y: 1, opacity: base, duration: 240, mode: A_SOFT});
                        } catch (e) {}
                    },
                });
            });
            after(760, () => {
                const rest = on === false ? 0 : 255;
                body.remove_all_transitions();
                body.scale_x = body.scale_y = 1;
                for (const w of waves) {
                    w.remove_all_transitions();
                    w.scale_x = w.scale_y = 1;
                    w.opacity = rest;
                }
            });
        };
    } else if (kind === 'moon') {
        const m = part('moon');
        const TILT = -16;
        let on = null;
        g.set = (state, animate) => {
            state = !!state;
            if (state === on)
                return;
            const first = on === null;
            on = state;
            m.remove_all_transitions();
            m.scale_x = m.scale_y = 1;
            if (!animate || first || !anims()) {
                m.rotation_angle_z = state ? TILT : 0;
                return;
            }
            m.rotation_angle_z = state ? 0 : TILT;   // from the other resting angle
            m.ease({rotation_angle_z: state ? TILT : 0, duration: 480, mode: A_BACK});
            m.ease({scale_x: 1.10, scale_y: 1.10, duration: 160, mode: A_OUT,
                onComplete: () => {
                    try { m.ease({scale_x: 1, scale_y: 1, duration: 320, mode: A_BACK}); } catch (e) {}
                }});
            after(560, () => {
                m.remove_all_transitions();
                m.rotation_angle_z = state ? TILT : 0;
                m.scale_x = m.scale_y = 1;
            });
        };
    } else if (kind === 'contrast') {
        const c = part('contrast');
        let on = null;
        let angle = 0;
        g.set = (state, animate) => {
            state = !!state;
            if (state === on)
                return;
            const first = on === null;
            on = state;
            c.remove_all_transitions();
            if (!animate || first || !anims()) {
                angle = state ? 180 : 0;
                c.rotation_angle_z = angle;
                return;
            }
            angle += 180;   // always spins the same way, like a knob
            c.ease({rotation_angle_z: angle, duration: 520, mode: A_BACK});
            after(640, () => {
                c.remove_all_transitions();
                c.rotation_angle_z = angle;
            });
        };
    }

    return g;
}

export function crea(ext, h) {
    let detailRoot = null;
    let detailCont = null;
    let mainKids = null;   // _panel's own children (hidden while a detail is open)
    let gen = 0;
    let currentKind = null;
    let closing = false;
    let anchor = null;     // actor that triggered opening the detail (used to pivot from it)
    let anchorRect = null; // its screen rectangle, measured when the sheet opens
    let morphBusy = false; // opening/return morph in flight: the ticker leaves the pod tags alone
    let sheetTagged = false; // detailRoot currently carries the LG pod tag (quick-toggle)
    let morphStashed = []; // tiles/blocks hidden one by one while the pressed block stays on screen

    /* Optional slight enlargement of the main-grid tile under the pointer
     * (the macOS 27 hover cue), active only while no detail sheet is open. */
    const HOVER_SCALE = 1.035;
    let tileHoverOn = true;
    let hoverWatchId = 0;

    // Chain from the pressed tile up to the block directly under the panel:
    // the morph keeps that block on screen, as the Notification Center does,
    // so the block you press is the one that turns into the sheet.
    function anchorChain(a) {
        const host = ext._panel;
        const out = [];
        if (!a || !host || a === detailRoot)
            return out;
        let n = a;
        try {
            while (n && n !== host) {
                out.push(n);
                n = n.get_parent();
            }
        } catch (e) {
            return [];
        }
        if (n !== host)
            return [];
        out.reverse();
        return out;
    }
    function stashHide(a) {
        if (!a || a === detailRoot)
            return;
        try {
            a.remove_all_transitions();
            a.opacity = 255;
            a.scale_x = 1;
            a.scale_y = 1;
            a.translation_x = 0;
            a.translation_y = 0;
            a.hide();
        } catch (e) {}
        morphStashed.push(a);
    }
    function unstashMorph() {
        for (const a of morphStashed.splice(0)) {
            try {
                if (!a.is_destroyed)
                    a.show();
            } catch (e) {}
        }
    }
    // Every tile back to rest (the blocks fade one by one during the morph,
    // so a plain show() of their rows would leave them transparent).
    function resetAllTiles() {
        const walk = (node) => {
            try {
                for (const ch of node.get_children()) {
                    if (ch === detailRoot)
                        continue;
                    if (ch instanceof St.Widget && ch.has_style_class_name('quick-toggle')) {
                        try {
                            ch.remove_all_transitions();
                            ch.opacity = 255;
                            ch.scale_x = 1;
                            ch.scale_y = 1;
                            ch.translation_x = 0;
                            ch.translation_y = 0;
                            ch.show();
                            ch._macHoverZoom = false;
                            ch._macHoverWait = 0;
                        } catch (e) {}
                    }
                    walk(ch);
                }
            } catch (e) {}
        };
        if (ext._panel)
            walk(ext._panel);
    }
    // Hide every child of `top` that is not on the chain (plus the pod tiles
    // sitting next to the pressed one in its row).
    function hideOffChain(top, chain, pods) {
        let n = top;
        for (let i = 1; i < chain.length; i++) {
            const next = chain[i];
            try {
                for (const ch of n.get_children()) {
                    if (ch === next)
                        continue;
                    stashHide(ch);
                }
            } catch (e) {}
            n = next;
        }
        try {
            for (const w of (pods || [])) {
                if (!w || w === anchor || w === detailRoot || chain.includes(w))
                    continue;
                stashHide(w);
            }
        } catch (e) {}
    }
    // Collapses double triggers (tap on the text area fires both the button's
    // click and the tile's own release): one opening per gesture.
    let lastOpenKind = null;
    let lastOpenMs = 0;
    let detailClickId = 0;

    /* ---------- style presets: grafica PulsarOS / grafica Mac and
     * animazione PulsarOS / animazione stile Mac ----------
     * The choice lives in ~/.config/pulsar-cc/stile.json. The animation preset
     * is written into animazione.json (the file extension.js reads on every
     * open), keeping the Pulsar profile aside so switching back restores it. */
    const STILE_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'pulsar-cc']);
    const STILE_FILE = GLib.build_filenamev([STILE_DIR, 'stile.json']);
    const ANIM_FILE = GLib.build_filenamev([STILE_DIR, 'animazione.json']);
    const stile = {style: 'pulsar', animation: 'pulsar', animPulsar: null};
    let graficaMac = false;
    const PULSAR_ANIM = {
        enabled: true, enter: true,
        enterBase: 0, enterStep: 14, enterDuration: 240, enterSettle: 90,
        enterScale: 0.94, enterRise: 26, enterOvershoot: 1.02,
        pressScale: 0.92, pressSquash: 0.06, pressDown: 80, pressUp: 240, pressOvershoot: 1.02,
        popScale: 1.12, popDown: 110, popUp: 230,
        iconOut: 80, iconIn: 200,
        sliderLift: 1.02, sliderUp: 140, sliderDown: 240,
        jiggle: 0.05,
    };
    const MAC_ANIM = {
        // No entrance cascade in the Mac style: the panel opens as one piece,
        // and no tile/slider falls in one after another.
        enabled: true, enter: false,
        enterBase: 0, enterStep: 0, enterDuration: 0, enterSettle: 0,
        enterScale: 1.0, enterRise: 0, enterOvershoot: 1.0,
        pressScale: 0.97, pressSquash: 0.015, pressDown: 70, pressUp: 220, pressOvershoot: 1.0,
        popScale: 1.03, popDown: 90, popUp: 200,
        iconOut: 70, iconIn: 170,
        sliderLift: 1.015, sliderUp: 110, sliderDown: 220,
        jiggle: 0.0,
    };

    function loadStile() {
        try {
            const s = layoutStore();
            if (s && !blurWatchId) {
                try {
                    blurWatchId = s.connect('changed::blur-radius', () => {
                        leggiBlur();
            leggiHoverScale();
                        refrescaVetro();
                    });
                } catch (e) {}
            }
            leggiBlur();
            if (s && s.settings_schema.has_key('style')) {
                stile.style = s.get_string('style') === 'mac' ? 'mac' : 'pulsar';
                stile.animation = s.get_string('animation') === 'mac' ? 'mac' : 'pulsar';
                const ap = s.get_string('anim-pulsar');
                if (ap) {
                    try { JSON.parse(ap); stile.animPulsar = ap; } catch (e) {}
                }
            } else if (GLib.file_test(STILE_FILE, GLib.FileTest.EXISTS)) {
                const [, bytes] = GLib.file_get_contents(STILE_FILE);
                const j = JSON.parse(new TextDecoder().decode(bytes));
                if (j && (j.style === 'mac' || j.style === 'pulsar')) stile.style = j.style;
                if (j && (j.animation === 'mac' || j.animation === 'pulsar')) stile.animation = j.animation;
                if (j && typeof j.animPulsar === 'string' && j.animPulsar) {
                    try { JSON.parse(j.animPulsar); stile.animPulsar = j.animPulsar; } catch (e) {}
                }
            }
        } catch (e) {}
        graficaMac = stile.style === 'mac';
    }
    function saveStile() {
        try {
            const s = layoutStore();
            if (s && s.settings_schema.has_key('style')) {
                s.set_string('style', stile.style);
                s.set_string('animation', stile.animation);
                s.set_string('anim-pulsar', stile.animPulsar || '');
                return;
            }
            GLib.mkdir_with_parents(STILE_DIR, 0o755);
            GLib.file_set_contents(STILE_FILE, `${JSON.stringify(stile, null, 4)}\n`);
        } catch (e) { warn(`stile save: ${e}`); }
    }

    /* Mac glass preset, set live through pinnaAO on the Quick Settings glass
     * (CC tiles + detail sheet share it): AO penumbra and an anchored rim light
     * on the top/bottom edges, dark on the sides, like the reference. */
    const VETRO_MAC = {
        // Black inner edge (AO) only where the top/bottom light does not
        // reach, i.e. the left and right sides; the corners get thinner as
        // they approach the lit top and bottom edges.
        ao_intensity: 0.78,
        ao_radius: 2.4,
        rim_directional_power: 2.0,
        light_angle_deg: 270.0,
        rim_intensity: 1.0,
        rim_light_color_intensity: 1.0,
        rim_width: 2.4,
        rim_power: 3.0,
    };
    /* Blur behind the whole Mac control centre: Liquid Glass has a single
     * blur for the Quick Settings glass, so Mac style uses this value and
     * PulsarOS gets its own back. It is adjustable from the extension's
     * preferences (schema key blur-radius). */
    let macBlurRadius = 6;
    let blurWatchId = 0;
    function leggiBlur() {
        try {
            const s = layoutStore();
            if (s && s.settings_schema.has_key('blur-radius'))
                macBlurRadius = Math.max(0, Math.min(24, s.get_int('blur-radius')));
        } catch (e) {}
    }
    /* The values Liquid Glass itself sets for the uniforms the Mac preset
     * overrides: kept so PulsarOS gets them back untouched when selected. */
    let vetroQS = null;
    let vetroGlass = null;
    let vetroOrigBlur = 2;
    // Composite-rect bounds of the Mac backdrop, in monitor coords.
    let macBgRect = null;
    let shaderMacRim = false;
    const vetroOrig = {};
    function leggiHoverScale() {
        try {
            const s = layoutStore();
            if (!s || !s.settings_schema.has_key('tile-hover-scale'))
                return;
            tileHoverOn = s.get_boolean('tile-hover-scale');
            if (!hoverWatchId) {
                hoverWatchId = s.connect('changed::tile-hover-scale', () => {
                    leggiHoverScale();
                });
            }
        } catch (e) {}
    }
    function syncHoverZoom() {
        if (!grid || !grid.get_parent() || morphBusy)
            return;
        const sheetUp = !!(detailRoot?.visible && detailRoot?.mapped);
        let ptr = null;
        try { ptr = global.get_pointer(); } catch (e) {}
        const now = GLib.get_monotonic_time() / 1000;
        const pressed = !!(ptr && (ptr[2] & Clutter.ModifierType.BUTTON1_MASK));
        if (pressed) {
            // The press animation owns the scale until it settles.
            for (const a of grid.get_children())
                a._macHoverWait = now + 320;
            return;
        }
        const active = tileHoverOn && !editMode && !sheetUp && !!ptr && grid.mapped;
        let gx = 0, gy = 0;
        if (active)
            [gx, gy] = grid.get_transformed_position();
        const defs = layoutDefs();
        for (const [id, def] of Object.entries(defs)) {
            const a = def.actor;
            if (!a || (a.is_destroyed && a.is_destroyed()) || a.get_parent() !== grid)
                continue;
            const g = geometry.get(id);
            let on = false;
            if (active && g && ptr) {
                const [px, py] = ptr;
                on = px >= gx + g.x && px <= gx + g.x + g.w &&
                    py >= gy + g.y && py <= gy + g.y + g.h;
            }
            if (a._macPressed || a._macEntering || a._jellyJiggle || drag || tug)
                continue;
            if (a._macHoverWait && now < a._macHoverWait)
                continue;
            const target = on ? HOVER_SCALE : 1;
            const cur = Number.isFinite(a.scale_x) ? a.scale_x : 1;
            if (a._macHoverZoom === on) {
                if (Math.abs(cur - target) <= 0.02)
                    continue;
                let trans = null;
                try {
                    trans = typeof a.get_transition === 'function'
                        ? a.get_transition('scale_x') : null;
                } catch (e) {}
                if (trans)
                    continue;
                // Only a press or click can leave a hovered pod at scale 1:
                // restore the hover scale once it is free again, never on the
                // way back out (that transition is handled above).
                if (!on || now - (a._macHoverAt || 0) < 240)
                    continue;
            }
            a._macHoverZoom = on;
            a._macHoverAt = now;
            if (Math.abs(cur - target) <= 0.0005)
                continue;
            try { a.set_pivot_point(0.5, 0.5); } catch (e) {}
            a.remove_all_transitions?.();
            a.ease({scale_x: target, scale_y: target, duration: 180, mode: EASE});
        }
    }
    function refrescaVetro() {
        if (!vetroQS)
            return;
        try {
            try { vetroGlass?.setBlurRadius?.(graficaMac ? macBlurRadius : vetroOrigBlur); } catch (e) {}
            if (graficaMac) {
                for (const [k, v] of Object.entries(VETRO_MAC))
                    vetroQS.set(k, v);
                vetroQS.set('mac_rim', 1.0);
                vetroQS.set('mac_bg', 1.0);
                return;
            }
            for (const k of Object.keys(VETRO_MAC)) {
                if (Object.prototype.hasOwnProperty.call(vetroOrig, k))
                    vetroQS.set(k, vetroOrig[k]);
            }
            vetroQS.set('ao_intensity', 0.0);
            vetroQS.set('shadow_intensity', 0.0);
            vetroQS.set('shadow_radius', 0.0);
            vetroQS.set('mac_rim', 0.0);
            vetroQS.set('mac_bg', 0.0);
        } catch (e) {}
    }
    function applyGrafica() {
        graficaMac = stile.style === 'mac';
        try {
            const p = ext._panel;
            if (p) {
                if (graficaMac) p.add_style_class_name('mac-style-mac');
                else p.remove_style_class_name('mac-style-mac');
            }
        } catch (e) {}
        syncPopupCorners();
        try {
            if (detailRoot)
                detailRoot._macPodRadius = popupPodRadius;
        } catch (e) {}
        try { globalThis.__pulsarLgMacRim?.(graficaMac); } catch (e) {}
        refrescaVetro();
        for (const b of [ext._display, ext._sound]) {
            try {
                if (!b || !b.slider)
                    continue;
                if (graficaMac)
                    installJellyKnob(b.slider, {width: 24, height: 16, height0: 28, glassW: 30, glassH: 26, owner: b});
                else
                    uninstallJellyKnob(b.slider);
            } catch (e) {}
        }
        if (graficaMac) {
            decorateChevrons();
        } else {
            for (const tile of chevrons) {
                try {
                    const ic = tile._macChevron;
                    if (!ic)
                        continue;
                    ic.remove_all_transitions?.();
                    ic.opacity = 0;
                    ic._macHover = false;
                } catch (e) {}
            }
        }
    }
    function applyAnimazione() {
        try {
            let cur = null;
            if (GLib.file_test(ANIM_FILE, GLib.FileTest.EXISTS)) {
                const [, bytes] = GLib.file_get_contents(ANIM_FILE);
                try { cur = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) {}
            }
            GLib.mkdir_with_parents(STILE_DIR, 0o755);
            if (stile.animation === 'mac') {
                // Remember the current Pulsar profile only if the file is not
                // already the Mac one (Mac profile has jiggle 0).
                if (cur && !(Number(cur.jiggle) > 0.001))
                    cur = null;
                if (cur) {
                    stile.animPulsar = JSON.stringify(cur);
                    saveStile();
                }
                const base = {...(cur || {}), ...MAC_ANIM};
                GLib.file_set_contents(ANIM_FILE, `${JSON.stringify(base, null, 4)}\n`);
            } else {
                let restore = null;
                try { restore = stile.animPulsar ? JSON.parse(stile.animPulsar) : null; } catch (e) {}
                // Pulsar profile already in place: do not rewrite the user's file.
                if (!restore && cur && Number(cur.jiggle) > 0.001)
                    return;
                const base = {...PULSAR_ANIM, ...(restore || {})};
                GLib.file_set_contents(ANIM_FILE, `${JSON.stringify(base, null, 4)}\n`);
            }
        } catch (e) { warn(`animazione style: ${e}`); }
    }

    /* Hover chevron on the detail-opening blocks, like the reference: a small
     * "›" appears on the right side while the pointer is on the block. The
     * tiles have a FixedLayout, so the icon sits at its pixel position; it is
     * tied to the pointer (checked by the ticker) because child-reactive
     * widgets make notify::hover unreliable on the tile itself. */
    const CHEVRON_SZ = 20;
    const CHEVRON_INSET = 9;
    const chevrons = [];
    function decorateChevrons() {
        const add = (tile) => {
            if (!tile || tile._macChevron)
                return;
            try {
                const ic = new St.Icon({
                    gicon: h.symbol('chevron'), icon_size: CHEVRON_SZ,
                    style_class: 'mac-tile-chevron', reactive: false, can_focus: false,
                });
                ic.set_position(0, 0);
                ic.opacity = 0;
                ic.translation_x = -3;
                try { ic.set_pivot_point(0.5, 0.5); } catch (e) {}
                tile.add_child(ic);
                tile._macChevron = ic;
                ic._macHover = false;
                chevrons.push(tile);
            } catch (e) {}
        };
        add(ext._wifi);
        add(ext._bt);
        add(ext._night);
        add(ext._dnd);
        add(ext._display);
        add(ext._sound);
    }
    function syncChevrons() {
        let ptr = null;
        try { ptr = global.get_pointer(); } catch (e) {}
        for (const tile of chevrons) {
            try {
                const ic = tile._macChevron;
                if (!ic || (ic.is_destroyed && ic.is_destroyed) ||
                    (tile.is_destroyed && tile.is_destroyed))
                    continue;
                // Right edge, vertically centred, on the tile's real size.
                // The two sliders carry their title at the top-left and the
                // bar lower down: there the chevron sits in the empty
                // top-right corner, a little lower than a quarter of the
                // height, clear of the bar and of the AirPlay button.
                const bw = tile.get_width ? tile.get_width() : 0;
                const bh = tile.get_height ? tile.get_height() : 0;
                if (bw > 40 && bh > 20) {
                    const slider = tile === ext._display || tile === ext._sound;
                    ic.set_position(
                        Math.round(bw - CHEVRON_INSET - CHEVRON_SZ),
                        slider ? Math.round(bh * 0.30 - CHEVRON_SZ / 2)
                            : Math.round((bh - CHEVRON_SZ) / 2));
                }
                let on = false;
                if (graficaMac && ptr && !editMode && tile.mapped && tile.get_parent()) {
                    const [x, y] = ptr;
                    const [tx, ty] = tile.get_transformed_position();
                    const [tw, th] = tile.get_transformed_size();
                    on = tw > 100 && x >= tx && x <= tx + tw && y >= ty && y <= ty + th;
                }
                if (ic._macHover === on)
                    continue;
                ic._macHover = on;
                ic.remove_all_transitions?.();
                ic.ease({
                    opacity: on ? 235 : 0,
                    translation_x: on ? 0 : -3,
                    duration: 140,
                    mode: EASE,
                });
            } catch (e) {}
        }
        syncJellyHover(ptr, editMode);
    }

    /* extension.js falls back to the KEY when it does not know one ("done",
     * "addBlock"), and that string is truthy: the fallback here was therefore
     * never used and the editor showed raw keys instead of the Italian text.
     * A translation wins only when it is really a different string. */
    function tr(k, fb) {
        try {
            const s = h.tr ? h.tr(k) : null;
            if (s && s !== k)
                return s;
        } catch (e) {}
        return fb;
    }
    function launch(cmd) { try { h.launch(cmd); } catch (e) { fail(e, 'launch ' + cmd); } }
    // The main tiles (`.mac-cc` Wi-Fi/Bluetooth/… pills) draw their "On/Off"
    // subtitle and bubble colour from extension.js's `_refresh()`, which only
    // runs when the menu opens or when a tile itself is toggled. Changing the
    // state from a detail panel therefore left the tile stale until the menu
    // was closed and reopened — refresh it explicitly after every such change.
    function syncMainTiles() {
        const doIt = () => {
            try { ext._refresh && ext._refresh(); } catch (e) { warn(`main refresh failed: ${e && (e.message || e)}`); }
        };
        doIt();
        // BlueZ applies `Powered` synchronously, but NetworkManager can settle a
        // beat later, so refresh once more to be sure the tile is never stale.
        delay(450).then(doIt);
    }

    /* ---------- animated icons of the main tiles ----------
     * extension.js builds the tiles right after crea() returns, so they are
     * decorated on an idle callback (and again on every re-enable: the module is
     * re-imported while the tiles are new). The glyphs live here because the
     * shell caches extension.js — a change there needs a login, this file only a
     * disable/enable.
     *
     * The state is read straight from the tile (the '.checked' pseudo-class that
     * extension.js flips in _refresh) instead of being guessed from the click, so
     * the icon always ends up agreeing with its tile. NetworkManager only answers
     * a moment after the click, hence the settle() re-reads. */
    const tiles = {};      // tile key -> glyph
    const tileState = {};  // tile key -> () => bool

    /* ---------- accent colour of the glyphs ----------
     * The colour of a glyph lives in the STYLESHEET, never in an inline style
     * written from JS. That is how the first versions did it (`:checked {
     * color: black }`) and it is the only way that cannot flicker: Liquid Glass
     * keeps a copy of the inline style of every actor inside a pod and writes it
     * back when the pod changes state, so a colour set with set_style() can be
     * replaced by the previous one for a few frames — the white blink of the
     * symbol on the white disc. CSS rules are never rewritten that way.
     *
     * The accent chosen in Settings becomes ONE class on the panel; the sheet
     * has a rule per palette colour (`.mac-accent-blue ... { color: #007aff }`),
     * so a colour change is a single class swap and every glyph follows it:
     * enabled = accent, disabled = white, like in the reference.
     */
    const ACCENT_FILE = GLib.build_filenamev([
        GLib.get_user_config_dir(), 'pulsaros', 'accent-color']);
    const GNOME_ACCENTS = {
        blue: '#007aff', teal: '#30b0c7', green: '#34c759', yellow: '#ffcc00',
        orange: '#ff9500', red: '#ff3b30', pink: '#ff2d55', purple: '#af52de',
        slate: '#8e8e93',
    };
    let accentHex = GNOME_ACCENTS.blue;
    let accentMon = null;
    let accentClass = null;

    function readAccentHex() {
        let hex = null;
        try {
            const [ok, bytes] = GLib.file_get_contents(ACCENT_FILE);
            if (ok) {
                const m = /^#?([0-9a-f]{6})$/i.exec(new TextDecoder().decode(bytes).trim());
                if (m) hex = `#${m[1].toLowerCase()}`;
            }
        } catch (e) { /* not created yet */ }
        if (!hex) {
            try {
                const s = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
                hex = GNOME_ACCENTS[s.get_string('accent-color')] || null;
            } catch (e) { /* older shell */ }
        }
        accentHex = hex || GNOME_ACCENTS.blue;
    }

    // The sheet has one rule per palette colour: an arbitrary hex coming from
    // Settings lands on the closest one.
    function accentName(hex = accentHex) {
        const rgb = value => [1, 3, 5].map(i => parseInt(value.substr(i, 2), 16));
        const [r, g, b] = rgb(hex.startsWith('#') ? hex : `#${hex}`);
        let best = 'blue', bestD = Infinity;
        for (const [name, value] of Object.entries(GNOME_ACCENTS)) {
            const [r2, g2, b2] = rgb(value);
            const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
            if (d < bestD) {
                bestD = d;
                best = name;
            }
        }
        return best;
    }

    function applyAccent() {
        const root = ext._panel;
        if (!root || root.is_destroyed)
            return;
        const want = `mac-accent-${accentName()}`;
        if (accentClass === want)
            return;
        for (const name of Object.keys(GNOME_ACCENTS)) {
            try { root.remove_style_class_name(`mac-accent-${name}`); } catch (e) {}
        }
        try { root.add_style_class_name(want); } catch (e) { return; }
        accentClass = want;
    }

    /* The glass under every pod is ONE shape drawn by Liquid Glass with a single
     * corner radius (`quick-settings-toggle-corner-radius`). Our pods have to
     * use exactly that radius, otherwise the two curves part near the corners
     * and a second contour shows up inside the pod. Keeping the setting in sync
     * from here means the geometry cannot drift (stylesheet.css uses the same
     * value on the tiles, the sliders, the media box and the detail sheet).
     *
     * 26px comes from an edge outline traced on the reference photo: every pod
     * there (the 153px wifi pill, the 128px sliders, the 273px player) uses the
     * same 44px corner at 2x, i.e. ~25px in our pixels, independent of size.
     * 22 read too square and 30 too round. The only piece macOS shapes
     * differently is the round button (a true circle), which one shared glass
     * radius cannot reproduce. */
    const POD_RADIUS = 34;
    /* 16 is the Cupertino-squircle setting: with the shader's cornerShape()
       formula, min(half side)/16 >= 2 hits the cap k = 2, so the corner spans
       the whole half-height with exponent ~4.4 (long straight sides, Apple-like
       continuous curve; radius 242 on a 200px pill clamps to the same place).
       Our pods use the very same curve (pod-*.png, baked with 16), so the glass
       radius must stay equal to POD_RADIUS. */
    let lg = null;
    try {
        lg = new Gio.Settings({
            schema_id: 'org.gnome.shell.extensions.liquid-glass@thinkingcoding1231.gmail.com'});
        if (Math.abs(lg.get_double('quick-settings-toggle-corner-radius') - POD_RADIUS) > 0.01)
            lg.set_double('quick-settings-toggle-corner-radius', POD_RADIUS);
    } catch (e) { lg = null; /* Liquid Glass not installed */ }

    /* Every Liquid Glass popup gets the same corner as the CC glass: the CC
     * pods' corner spans POD_RADIUS px along the edge (cornerShape() multiplies
     * the radius by 1 + corner smoothing, so the requested radius is divided
     * by that factor). Applied only in the Mac style; when the style goes back
     * to PulsarOS the original Liquid Glass values are restored. */
    const POPUP_CORNER_SPAN = POD_RADIUS;
    const POPUP_RADIUS_KEYS = ['menu-corner-radius', 'panel-menu-corner-radius',
        'desktop-menu-corner-radius', 'notification-corner-radius', 'osd-corner-radius'];
    const popupRadiusOrig = {};
    let popupPodRadius = 0;
    function syncPopupCorners() {
        if (!lg)
            return;
        try {
            const schema = lg.settings_schema;
            for (const k of POPUP_RADIUS_KEYS) {
                if (!schema.has_key(k) || (k in popupRadiusOrig))
                    continue;
                popupRadiusOrig[k] = lg.get_double(k);
            }
            const s = schema.has_key('glass-corner-smoothing')
                ? Math.max(0, Math.min(1, lg.get_double('glass-corner-smoothing'))) : 0;
            const r = POPUP_CORNER_SPAN / (1 + s);
            popupPodRadius = graficaMac ? r : 0;
            for (const k of Object.keys(popupRadiusOrig)) {
                const want = graficaMac ? r : popupRadiusOrig[k];
                if (Math.abs(lg.get_double(k) - want) > 0.01)
                    lg.set_double(k, want);
            }
        } catch (e) {}
    }

    /* ---------- glass tone and adaptive text ----------
     * Both belong to the surface that actually frosts the pods, the notification
     * centre and the panel menus, i.e. Liquid Glass: keeping them in one place
     * per surface is what makes the circles and the pills read as the same
     * material. Nothing is painted by us here, so there is no second tint that
     * can drift.
     *
     * Tone: the pods carry the widgets' own tint — that is what put the circles
     * and the pills on the same tone as the desktop widgets — plus a veil, which
     * is what gives the glass a body of its own instead of leaving it empty. The
     * veil used to be a grey at 0.45 and made the pods look dirtier than the
     * widgets; it is back at roughly a third of that strength and in the theme's
     * own ink: white in the light theme, charcoal in the dark one. Liquid Glass
     * takes ONE colour/strength pair per surface, so the two layers live in that
     * single value: the veil's colour with the widget tone's strength as its
     * floor. VEIL is the only place to tune it.
     *
     * Text: `*-enable-adaptive-text-color` measures what is behind each surface
     * and paints its labels light on dark, dark on light — but what is behind is
     * the wallpaper, not the tinted glass. Once the pods have a tone of their
     * own the sample and the surface disagree (a dark tint on a bright wallpaper
     * kept dark text), so adaptive text is switched off here and the text follows
     * the same theme signal as the tone: stylesheet.css paints our own labels
     * dark under `.mac-light`, and GNOME's notifications and menus keep the
     * shell theme's colour, which is the one matching that tone. */
    const WIDGET_TINT = {color: '#000000', strength: 0.10};
    const GLASS_SURFACES = ['quick-settings', 'notification', 'menu', 'panel-menu'];
    const LG_UUID = 'liquid-glass@thinkingcoding1231.gmail.com';
    const VEIL = {
        light: {color: '#f6f5f4', strength: 0.08},   // was 0.45: far too strong
        dark: {color: '#101012', strength: 0.08},
    };

    /* The tone the desktop widgets are drawn with: the veil is added on top of
     * it, never under, so the pods keep following widgets if someone changes
     * that in Liquid Glass' own preferences. */
    function widgetTone() {
        try {
            return {
                color: lg.get_string('desktop-widget-tint-color') || WIDGET_TINT.color,
                strength: lg.get_double('desktop-widget-tint-strength'),
            };
        } catch (e) {
            return WIDGET_TINT;
        }
    }

    /* Widget tone + veil, folded into the one pair Liquid Glass accepts: the
     * strength is the widget's plus the veil's (so the veil is always a little
     * more than the widgets), the colour is the veil's (that is the ink the
     * theme wants on the glass). */
    function glassTone(light) {
        const base = widgetTone();
        const veil = light ? VEIL.light : VEIL.dark;
        return {
            color: veil.color,
            strength: Math.min(0.4, Math.round((base.strength + veil.strength) * 100) / 100),
        };
    }
    let iface = null;
    let schemeId = 0;
    let themeId = 0;

    function interfaceSettings() {
        if (!iface) {
            try {
                iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            } catch (e) { iface = null; }
        }
        return iface;
    }

    /* prefer-light / prefer-dark, and for "default" the gtk theme's own name is
     * the best hint the shell gives us. */
    function lightTheme() {
        const s = interfaceSettings();
        if (!s)
            return false;
        try {
            const scheme = s.get_string('color-scheme');
            if (scheme === 'prefer-light')
                return true;
            if (scheme === 'prefer-dark')
                return false;
            return !/dark/i.test(s.get_string('gtk-theme'));
        } catch (e) {
            return false;
        }
    }

    function applyGlassTone() {
        const light = lightTheme();
        if (lg) {
            const tone = glassTone(light);
            for (const surface of GLASS_SURFACES) {
                try {
                    if (lg.get_string(`${surface}-tint-color`) !== tone.color)
                        lg.set_string(`${surface}-tint-color`, tone.color);
                    if (Math.abs(lg.get_double(`${surface}-tint-strength`) - tone.strength) > 0.01)
                        lg.set_double(`${surface}-tint-strength`, tone.strength);
                } catch (e) { /* that surface has no tint on this build */ }
            }
            // Text and tone have to come from the same signal, or the pods turn
            // dark while the labels stay dark too (see the note above TONE).
            for (const surface of GLASS_SURFACES) {
                try {
                    if (lg.get_boolean(`${surface}-enable-adaptive-text-color`))
                        lg.set_boolean(`${surface}-enable-adaptive-text-color`, false);
                } catch (e) { /* that surface has no adaptive text on this build */ }
            }
        }
        stampTheme(light);
        scrubTextColors();
    }

    /* Liquid Glass paints its sampled colour inline on every label and icon of
     * the menu, and only takes those styles back when the whole effect is
     * rebuilt — not when a menu closes. With adaptive text off our stylesheet is
     * what colours the pods, so a colour left over from an earlier open would sit
     * on top of it and the text would keep the old theme's ink. Drop the inline
     * `color` declarations inside the panel here; nothing else of the style is
     * touched (the album art keeps its background-image).
     *
     * Cleaning the actor is not enough on its own. A stylesheet rule loses
     * against ANY inline declaration, and Liquid Glass keeps its own copy of the
     * inline style of every sub-actor of a pod (`styledSubs[].origStyle` in
     * toggleStyles.js) which it writes back on every re-sample: a `color`
     * sampled while the light theme was on therefore came back a frame after
     * this had removed it, and the labels stayed black on the dark glass. Those
     * copies — and the managers' `_styledActors` maps, the same bookkeeping kept
     * by the adaptive-text pass — are cleaned here too, so there is no dark ink
     * left anywhere for Liquid Glass to restore. */
    const COLOR_RULE = /^(-st-icon-foreground-)?color\s*:/i;

    // The same style with its colour declarations removed. null = nothing to do.
    function withoutColor(style) {
        if (!style || !style.split(';').some(r => COLOR_RULE.test(r.trim())))
            return null;
        const kept = style.split(';').map(s => s.trim()).filter(Boolean)
            .filter(rule => !COLOR_RULE.test(rule));
        return kept.length ? `${kept.join('; ')};` : '';
    }

    function cleanGlassTextCaches() {
        try {
            const state = Main.extensionManager?.lookup?.(LG_UUID)?.stateObj ?? null;
            const regs = state?._quickSettingsManager?._toggleStyles?._toggleRegions;
            if (regs instanceof Map) {
                for (const entry of regs.values()) {
                    for (const rec of (entry && entry.styledSubs) || []) {
                        const clean = withoutColor(rec.origStyle);
                        if (clean !== null)
                            rec.origStyle = clean;
                    }
                }
            }
            for (const mgr of [state?._quickSettingsManager, state?._notificationCenterGlass,
                               state?._notificationManager]) {
                const map = mgr?._styledActors;
                if (!(map instanceof Map))
                    continue;
                for (const [actor, orig] of [...map.entries()]) {
                    const clean = withoutColor(orig);
                    if (clean !== null)
                        map.set(actor, clean);
                    // The actor may still be carrying the last sampled colour:
                    // those maps cover the notification drawer and the menus
                    // too, so the same dark ink is removed where it is shown.
                    try {
                        const live = withoutColor(actor.get_style && actor.get_style());
                        if (live !== null)
                            actor.set_style(live || null);
                    } catch (e) { /* actor gone */ }
                }
            }
        } catch (e) { /* no Liquid Glass, or a build with other internals */ }
    }

    function scrubTextColors() {
        const strip = (a) => {
            try {
                if (a instanceof St.Widget) {
                    const clean = withoutColor(a.get_style());
                    if (clean !== null)
                        a.set_style(clean || null);
                }
                for (const child of a.get_children())
                    strip(child);
            } catch (e) { /* an actor already gone */ }
        };
        try { if (ext._panel) strip(ext._panel); } catch (e) {}
        cleanGlassTextCaches();
    }
    /* The CSS half of the tone: `.mac-light` on the panel turns our own white
     * labels, icons and controls dark (end of stylesheet.css), so the text
     * follows the glass instead of the wallpaper behind it. */
    function stampTheme(light = lightTheme()) {
        try {
            const panel = ext._panel;
            if (!panel || panel.is_destroyed)
                return;
            const has = panel.has_style_class_name('mac-light');
            if (light && !has) {
                panel.add_style_class_name('mac-light');
            } else if (!light && has) {
                panel.remove_style_class_name('mac-light');
            }
        } catch (e) { /* panel not built yet */ }
    }

    applyGlassTone();
    try {
        const s = interfaceSettings();
        if (s) {
            schemeId = s.connect('changed::color-scheme', () => applyGlassTone());
            themeId = s.connect('changed::gtk-theme', () => applyGlassTone());
        }
    } catch (e) { /* not fatal */ }

    // Every button that can change a glyph's state. The bubble and the text
    // area are two separate St.Buttons inside the same pill, so both must be
    // listened to (the bubble alone was not enough: clicking the label left
    // the glyph stale, e.g. Do Not Disturb stayed an empty white disc).
    function textButtonOf(tile) {
        if (!tile)
            return null;
        if (tile._textBtn)
            return tile._textBtn;
        // extension.js is cached by the shell and the running copy predates
        // `_textBtn`, so fall back to walking the pill once.
        try {
            const row = tile.get_first_child ? tile.get_first_child() : null;
            for (const c of (row ? row.get_children() : [])) {
                if (c.has_style_class_name && c.has_style_class_name('mac-tile-text-btn'))
                    return c;
            }
        } catch (e) {}
        return null;
    }

    try {
        readAccentHex();
        accentMon = Gio.File.new_for_path(ACCENT_FILE)
            .monitor_file(Gio.FileMonitorFlags.NONE, null);
        accentMon.connect('changed', () => {
            readAccentHex();
            applyAccent();
        });
    } catch (e) { warn(`accent monitor: ${e && (e.message || e)}`); }

    delay(0).then(() => {
        applyAccent();
        // The GNOME accent is the fallback when the Settings file is missing,
        // and it can be changed from Settings while the panel is built.
        try {
            const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            iface.connect('changed::accent-color', () => {
                readAccentHex();
                applyAccent();
            });
        } catch (e) {}
    });

    /* Keep the tiles in sync with their real state while the menu is open.
     * The state changes asynchronously (D-Bus), and can also change from
     * outside this module; without this poll a tile toggled from its label
     * could keep a glyph stuck in the previous state until the next open. */
    /* ---------- the album cover ----------
     * St would not paint the cover straight from the player's own file:// URL
     * (the box stayed empty), while the covers the original extension laid down
     * in the shell's cache always worked. So the artwork is copied once into
     * ~/.cache/macos-cc-art/<md5>.jpg — the same cache-then-reference approach
     * the GitHub version uses for downloaded covers — and the actor is pointed
     * at that copy. It is re-applied whenever extension.js writes the original
     * URL back (track change, refresh), and it fixes the box size too: 40px now,
     * while extension.js still writes the 38 it was built with. */
    const ART_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'macos-cc-art']);
    const ART_OVERRIDE = 'background-color: transparent !important; ';
    let artApplied = null;

    function copyArt(url) {
        try {
            const path = decodeURIComponent(url.replace(/^file:\/\//, ''));
            const sum = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, -1);
            GLib.mkdir_with_parents(ART_DIR, 0o755);
            const dest = GLib.build_filenamev([ART_DIR, `${sum}.jpg`]);
            if (!GLib.file_test(dest, GLib.FileTest.EXISTS)) {
                Gio.File.new_for_path(path).copy(Gio.File.new_for_path(dest),
                    Gio.FileCopyFlags.NONE, null, null);
            }
            return GLib.file_test(dest, GLib.FileTest.EXISTS) ? dest : null;
        } catch (e) {
            return null;
        }
    }

    function syncArt() {
        try {
            const art = ext._art;
            if (!art || !art.get_style)
                return;
            const style = art.get_style() || '';
            // extension.js already places the cover at the card's real size
            // (40px) from its own cache copy: nothing left to re-apply.
            if (/background-size:\s*40px/.test(style)) {
                artApplied = null;
                return;
            }
            const m = /background-image:\s*url\("file:\/\/(.*?)"\)/.exec(style);
            if (!m) {
                artApplied = null;
                return;
            }
            const url = `file://${m[1]}`;
            const local = copyArt(url);
            if (!local)
                return;
            artApplied = url;
            art.set_style(`${ART_OVERRIDE}background-image: url("file://${local}"); background-size: 40px 40px;`);
        } catch (e) { /* no player yet */ }
    }

    let tilePollId = 0;
    function startTilePoll() {
        if (tilePollId)
            return;
        tilePollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            for (const k of Object.keys(tileState))
                syncTile(k, false);
            // The track can change while the menu is open.
            syncArt();
            return GLib.SOURCE_CONTINUE;
        });
    }
    function stopTilePoll() {
        if (!tilePollId)
            return;
        try { GLib.source_remove(tilePollId); } catch (e) {}
        tilePollId = 0;
    }

    function syncTile(key, animate, forced) {
        const g = tiles[key], st = tileState[key];
        if (!g)
            return;
        try { g.set(forced === undefined ? (st ? st() : false) : !!forced, animate); } catch (e) {}
    }

    // Re-read a few times: the wifi state only lands after the round trip.
    function settle(key, times = [60, 320, 700, 1200]) {
        for (const ms of times)
            delay(ms).then(() => syncTile(key, true));
    }

    /* Only the symbols get smaller, never what carries them: the glyphs are
     * built at a fixed pixel size (their layers are sized in the constructor),
     * so the one knob for all of them is a scale on the glyph actor itself.
     * The discs, the circles and their hit areas keep their size. */
    const SYMBOL_SCALE = 0.92;
    function shrinkGlyph(g) {
        try {
            g.actor.set_pivot_point(0.5, 0.5);
            g.actor.scale_x = g.actor.scale_y = SYMBOL_SCALE;
        } catch (e) { /* no actor */ }
        return g;
    }

    function tileGlyph(key, tile, kind, size, cls = 'mac-icon') {
        const bub = tile && tile._bubble;
        if (!bub)
            return null;
        const g = shrinkGlyph(makeGlyph(kind, size, h, cls));
        const old = bub.get_child && bub.get_child();
        try { bub.set_child(g.actor); } catch (e) { return null; }
        if (old) old.destroy();
        tiles[key] = g;
        tileState[key] = () => {
            try { return bub.has_style_pseudo_class('checked'); } catch (e) { return false; }
        };
        g.set(tileState[key](), false);
        // Both halves of the pill are buttons: follow either one, or the glyph
        // keeps the old state when the label is used instead of the bubble.
        const onClick = () => settle(key);
        try { bub.connect('clicked', onClick); } catch (e) {}
        const tb = textButtonOf(tile);
        if (tb) {
            try { tb.connect('clicked', onClick); } catch (e) {}
        }
        return g;
    }

    let decorated = false;

    /* The shell caches extension.js, so the column widths that the running
     * copy was built with are still the old ones. The classes are inert until
     * the stylesheet defines them, so adding them here retunes the layout on
     * the next disable/enable instead of waiting for a login. */
    /* ---------- the two rows with the round buttons ----------
     * These two rows hold three pods where the others hold two, so their widths
     * have to add up to the same 318px grid: 153 (pill) + 12 + 70 + 13 + 70.
     * With the circles at 73 the pair came to 158 and either the pair or the
     * pill beside it had to be pushed off the grid, which is what made the gap
     * next to the circles smaller than all the others. Nothing is translated
     * any more — the numbers themselves fit — this only clears a shift left by
     * an earlier pass and reports what it sees. */
    function alignCircleRows() {
        if (grid)
            return;   // the grid places every pod itself
        try {
            for (const c of [ext._stage, ext._dark]) {
                const group = c && c.get_parent();
                const row = group && group.get_parent();
                if (!group || !row || !row.get_children)
                    continue;
                group.translation_x = 0;
                for (const k of row.get_children())
                    if (k !== group)
                        k.translation_x = 0;
            }
        } catch (e) { /* rows not built yet */ }
    }

    function retuneLayout() {
        const mark = (actor, cls) => {
            try { actor && actor.add_style_class_name(cls); } catch (e) {}
        };
        mark(ext._wifi && ext._wifi.get_parent(), 'mac-left-col');
        mark(ext._mediaTile && ext._mediaTile.get_parent(), 'mac-right-col');
        mark(ext._stage && ext._stage.get_parent(), 'mac-row-circles');
        mark(ext._dark && ext._dark.get_parent(), 'mac-row-circles');
        // The four round buttons are circles in the reference, while the pods
        // there share one small corner. One glass radius cannot be both, so
        // each button hands Liquid Glass its own radius (the patch reads
        // `_macPodRadius` in the region builder; 0/absent keeps POD_RADIUS).
        // 34 = half of the 67px button: the glass then reads as a true circle
        // instead of the 26px squircle it would inherit from the shared radius.
        // 70 is what makes a pill plus two circles fill the row exactly:
        // 153 + 12 + 70 + 13 + 70 = 318. At 73 the pair was 5px wider than the
        // grid, so the gap on the inside of the circles stopped matching the
        // 12px everywhere else (it read as the pair hanging off the grid).
        const CIRCLE = 70;
        for (const c of [ext._stage, ext._mirror, ext._dark, ext._shot]) {
            try {
                if (!c)
                    continue;
                if (!c._macCircleFit) {
                    c.set_size(CIRCLE, CIRCLE);
                    c.shape?.set_size(CIRCLE, CIRCLE);
                    c.button?.set_size(CIRCLE, CIRCLE);
                    c._macCircleFit = true;
                }
                // Half of the 70px button: a true circle, not a squircle.
                c._macPodRadius = CIRCLE / 2;
            } catch (e) {}
        }
        alignCircleRows();
        // Every pill hands Liquid Glass the same outline controlCenter.js
        // paints in Cairo: radius = half the height (34 on the 89px pod) and
        // Apple's exponents (2.88 across, 1.9 down). The glass takes the very
        // same numbers from the region builder, so its edge lands on the
        // painted one instead of drawing a second, slightly different curve.
        const pill = (actor, half) => {
            try {
                if (!actor)
                    return;
                actor._macPodRadius = half;
                actor._macPodRadiusX = half;
                actor._macPodExpX = 2.88;
                actor._macPodExpY = 1.9;
            } catch (e) {}
        };
        pill(ext._wifi, 35.5);
        pill(ext._bt, 35.5);
        pill(ext._night, 35.5);
        pill(ext._dnd, 35.5);
        // A little less round than the pills: at 62px tall a capsule read as a
        // lozenge, while the reference keeps a softer, boxier rounded rect.
        pill(ext._display, 26);
        pill(ext._sound, 26);
        /* The option disc inside every pill was a 38% white sheen, which over
         * the dark glass read as a grey circle instead of glass. The fill is
         * painted by controlCenter.js, which the shell caches until a login, so
         * the draw is replaced here on the live shape, same geometry (disc at
         * cx 33, r 19) and much less white. */
        for (const t of [ext._wifi, ext._bt, ext._night, ext._dnd])
            transparentDisc(t);
        /* The whole panel is scaled up by GROW ~5% from the geometry
         * controlCenter.js was built with (146x68 pills, 303x62 sliders,
         * 147x147 player, 68px circles, 11px gaps). Everything inside a pod is
         * positioned from its top-left corner in the same coordinate system, so
         * each block below is the old measurement times GROW: proportions and
         * positions are kept, the text is drawn at a bigger size instead of
         * being stretched, and the panel grows with its content.
         *
         * This has to happen here: the shell caches controlCenter.js (it bakes
         * PILL_H, MEDIA, SLIDER_H...) until a login, while this module is
         * re-imported on every enable. The stylesheet carries the same numbers,
         * so a pod's own CSS box and the pod cannot disagree. */
        const GROW = 1.05;
        for (const t of [ext._wifi, ext._bt, ext._night, ext._dnd]) {
            try {
                if (!t || t._macTall)
                    continue;
                const W = 153, H = 71;
                const TW = W - 65 - (graficaMac ? 18 : 0);
                t.set_size(W, H);
                t.shape?.set_size(W, H);
                if (t.textBtn) {
                    t.textBtn.set_size(TW, H);
                    t.textBtn.set_position(62, 0);
                }
                if (t.textBox)
                    t.textBox.set_size(TW, H);
                for (const l of [t.titleLabel, t.subLabel])
                    l && (l.width = TW);
                t._macTall = true;
            } catch (e) { /* not there yet */ }
        }
        /* The player's buttons are packed from the left edge of their 147px row
         * (three 30px buttons plus a 6px margin on each side = 126px), so the
         * group sat 21px left of centre. Two elastic spacers centre it in the
         * row whatever the number of buttons; the row declares spacing 0 (see
         * `.mac-media-controls`), so they add no gap of their own. */
        try {
            const row = ext._mediaTile && ext._mediaTile.controls;
            if (row && !row._macCentred) {
                row.insert_child_at_index(new St.Widget({x_expand: true}), 0);
                row.add_child(new St.Widget({x_expand: true}));
                row._macCentred = true;
            }
        } catch (e) { /* no player yet */ }
        /* Taller pills make that first row 4px taller. The player square and the
         * round buttons keep their own size and centre in the row instead of
         * being stretched by it (a stretched pod would no longer be a square, and
         * a stretched circle is no circle). */
        try {
            if (ext._mediaTile && !ext._mediaTile._macFitted)
                ext._mediaTile.y_align = Clutter.ActorAlign.CENTER;
        } catch (e) {}
        for (const c of [ext._stage, ext._mirror, ext._dark, ext._shot]) {
            try {
                if (c && !c._macFitted)
                    c.y_align = Clutter.ActorAlign.CENTER;
            } catch (e) {}
        }
        // The two pills that share a row with the round buttons keep their own
        // height instead of being stretched: a stretched pill would no longer
        // match its own drawn outline.
        for (const t of [ext._night, ext._dnd]) {
            try {
                if (t && !t._macFitted)
                    t.y_align = Clutter.ActorAlign.CENTER;
            } catch (e) {}
        }
        /* The option disc of every pill: a touch smaller and a touch further
         * right than the constants controlCenter.js was built with (r 19 at
         * cx 33): 36px across means r 18, so 1px right keeps the disc's right
         * edge exactly where the text block starts. Done here, on the
         * live pods, because controlCenter.js is cached by the shell until a
         * login; the hit area and the glyph follow the disc. */
        for (const t of [ext._wifi, ext._bt, ext._night, ext._dnd]) {
            try {
                const sh = t && t.shape;
                if (!sh || sh._macDiscFit)
                    continue;
                const W = sh.width || 153, H = sh.height || 71;
                sh.set_pivot_point(33 / W, 0.5);          // about the disc itself
                sh.scale_x = sh.scale_y = 1;
                sh.translation_x = 3;                     // cx 33 -> 36
                if (t.bubble) {
                    t.bubble.set_size(38, 38);
                    t.bubble.set_position(17, Math.round((H - 38) / 2));
                }
                sh._macDiscFit = true;
            } catch (e) { /* a pod that is not there yet */ }
        }
        // The square player pod is an Apple squircle (the reference's is a
        // squircle too, not a pill), so it keeps the drawn image and asks the
        // glass for a smaller corner: R = 2r = 36 on 146px, exponent 4.38.
        // The player square uses the same drawn outline (34 corner and
        // straight sides), so it needs the exponents as well.
        try {
            const m = ext._mediaTile;
            if (m) {
                if (!m._macSquareFit) {
                    // 153 and not 154: the column it lives in is 153 wide, so a
                    // 154 square was squeezed by 1px and stopped being square.
                    m.set_size(153, 153);
                    m.shape?.set_size(153, 153);
                    if (m.art) {
                        m.art.set_size(40, 40);
                        m.art.set_position(15, 14);
                    }
                    for (const l of [m.titleLabel, m.subLabel])
                        l && (l.width = 153 - 30);
                    // Cover 15..55, title 71..89, subtitle 91..106, then the
                    // centred controls 106..138: no line sits on the glyphs.
                    m.titleLabel?.set_position(15, 71);
                    m.subLabel?.set_position(15, 91);
                    if (m.controls) {
                        m.controls.set_size(153, 32);
                        m.controls.set_position(0, 106);
                    }
                    m._macSquareFit = true;
                }
                m._macPodRadius = 36;
                m._macPodRadiusX = 36;
                m._macPodExpX = 2.88;
                m._macPodExpY = 1.9;
            }
        } catch (e) {}
    }

    /* Less white on the option disc: the sheen is what makes the circle read as
     * a grey blob on the pod, while macOS keeps it as glass. Quantities are the
     * ones controlCenter.js paints (BUBBLE_CX 33, BUBBLE 38, height/2), only
     * the alpha changes. */
    const DISC_SHEEN = 0.16;
    function transparentDisc(t) {
        const sh = t && t.shape;
        if (!sh || sh._macDiscPaint)
            return;
        sh._macDiscPaint = true;
        sh._draw = function () {
            const cr = this.get_context();
            const [w, h] = this.get_surface_size();
            if (w < 8 || h < 8) {
                cr.$dispose();
                return;
            }
            cr.save();
            if (this._macSq) {
                // A shrunk pill is a round block: off is the glass itself (no
                // little white disc floating in the middle), on is the solid
                // white circle the four round buttons paint.
                if (this._on) {
                    cr.newPath();
                    cr.arc(w / 2, h / 2, Math.min(w, h) / 2, 0, 2 * Math.PI);
                    cr.setSourceRGBA(1, 1, 1, 1);
                    cr.fill();
                }
                cr.restore();
                cr.$dispose();
                return;
            }
            const cx = 33;
            const cy = h / 2;
            const r = 19;
            if (this._on) {
                cr.newPath();
                cr.arc(cx, cy, r, 0, 2 * Math.PI);
                cr.setSourceRGBA(1, 1, 1, 1);
                cr.fill();
            } else {
                cr.newPath();
                cr.arc(cx, cy, r, 0, 2 * Math.PI);
                const light = new Cairo.LinearGradient(0, cy - r, 0, cy + r);
                light.addColorStopRGBA(0.00, 1, 1, 1, DISC_SHEEN);
                light.addColorStopRGBA(0.55, 1, 1, 1, DISC_SHEEN * 0.62);
                light.addColorStopRGBA(1.00, 1, 1, 1, DISC_SHEEN * 0.78);
                cr.setSource(light);
                cr.fill();
            }
            cr.restore();
            cr.$dispose();
        };
        try { sh.queue_repaint(); } catch (e) {}
    }

    /* The two slider bars: 303x62 -> 318x65, with the title and the row of
     * controls moved by the same factor (they are positioned in the pod's own
     * coordinates by controlCenter.js). */
    function fitSliders() {
        for (const b of [ext._display, ext._sound]) {
            try {
                if (!b || b._macSliderFit)
                    continue;
                // A little taller than before (65 -> 72): the brightness and
                // volume pods were the two that read as squeezed.
                b.set_size(318, SLIDER_H);
                b.shape?.set_size(318, SLIDER_H);
                b.titleLabel?.set_position(19, 12);
                if (b.row) {
                    // Full width again: the pod is taller, and a 250px row made
                    // the bar and its two symbols look shrunken.
                    b.row.set_size(284, 28);
                    b.row.set_position(17, 34);
                }
                b._macSliderFit = true;
            } catch (e) { /* not there yet */ }
        }
    }

    function decorateTiles() {
        if (decorated)
            return;
        decorated = true;
        retuneLayout();
        fitSliders();
        setupEditor();
        try {
            const wifiG = tileGlyph('wifi', ext._wifi, 'wifi', 26);
            tileGlyph('sun', ext._night, 'sun', 26);
            const dndG = tileGlyph('moon', ext._dnd, 'moon', 26);

            // NetworkManager applies the change at once, but extension.js only
            // repaints the tile after its own deferred refresh: read the real
            // value so the arcs fill without that wait.
            if (wifiG && ext._wifi && ext._wifi._bubble) {
                ext._wifi._bubble.connect('clicked', () => {
                    for (const ms of [90, 350, 800]) {
                        delay(ms).then(() => {
                            try {
                                propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager',
                                    '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager',
                                    'WirelessEnabled')
                                    .then(v => syncTile('wifi', true, v)).catch(() => {});
                            } catch (e) {}
                        });
                    }
                });
            }

            // Dark mode is a round button with no bubble: its state lives on the
            // button itself (extension.js: _toggleDark -> _refresh -> setOn).
            // The tile is now a CircleTile wrapper, so the icon lives on the
            // inner St.Button (dark.button); fall back to the tile itself.
            const dark = ext._dark;
            if (dark) {
                const host = (dark.set_child && dark) || dark.button || dark;
                const g = shrinkGlyph(makeGlyph('contrast', 32, h, 'mac-icon'));
                const old = host.get_child && host.get_child();
                host.set_child(g.actor);
                if (old) old.destroy();
                tiles.dark = g;
                tileState.dark = () => {
                    try { return dark.has_style_pseudo_class('checked'); } catch (e) { return false; }
                };
                g.set(tileState.dark(), false);
                (dark.button ?? dark).connect('clicked', () => {
                    // extension.js has already switched the scheme by now, so a
                    // prompt raised before the theme sync was quieted is closed
                    // here as well; the countdown cannot log anyone out.
                    muteThemePrompt();
                    closeThemePrompt(themeExtension());
                    settle('dark');
                });
            }

            // Sound slider: the speaker waves ripple while the volume changes.
            const snd = ext._sound;
            const row = (snd && snd.row) || (snd && snd.get_children && snd.get_children()[1]);
            if (row && snd.slider) {
                const ic = row.get_children().filter(c => c instanceof St.Icon).pop();
                if (ic) {
                    const g = makeGlyph('speaker', 22, h, 'mac-small');
                    row.replace_child(ic, g.actor);
                    ic.destroy();
                    tiles.speaker = g;
                    snd.slider.connect('notify::value', () => g.pulse());
                }
            }

            if (dndG && !('rotation_angle_z' in dndG.actor))
                warn('glyphs: rotation_angle_z unavailable, the tilt is off');

            // Mac graphic style only: jelly knobs on the two main sliders and
            // the hover chevrons on the blocks that open a detail panel.
            if (graficaMac) {
                if (ext._display?.slider)
                    installJellyKnob(ext._display.slider, {width: 30, height: 20, height0: 28, owner: ext._display});
                if (ext._sound?.slider)
                    installJellyKnob(ext._sound.slider, {width: 30, height: 20, height0: 28, owner: ext._sound});
                decorateChevrons();
            }

            // The other extension may have been re-enabled since the last time,
            // which would have replaced the quieted theme sync.
            muteThemePrompt();
        } catch (e) {
            warn(`tile glyphs failed: ${e && (e.message || e)}`);
        }
    }


    /* ================= the editable Control Center =================
     * A free-positioning grid inside `.mac-cc` holds the real pods, so the
     * panel can be edited: blocks move, they can be removed and put back, and
     * the toggle pills can shrink to a round block and grow again. The list
     * survives a close, a logout and a reboot because it is a GSettings key
     * (`schemas/cc-layout.gschema.xml`), written on every change.
     *
     * Geometry: the four grid columns are 70px wide with 38/3 = 12.667px
     * between them, so 4 cells + 3 gaps = 318 — the width the panel already
     * has; two cells are 153 (the current pill), one row is 73 and the rows are
     * 12 apart. Nothing about the tuned look changes when the default layout is
     * in place: wifi and bluetooth stack in the first column, the player spans
     * the second, and the two rows of round blocks pack exactly as before.
     *
     * The list lives in its own schema on purpose: the shell caches the
     * extension's main schema in-process, so a key added there would only be
     * visible after a login. This one is loaded through its own schema source,
     * which is re-read every time the module is.
     */
    const GRID_SCHEMA_ID = 'org.gnome.shell.extensions.macos-control-centre-lg.layout';
    const GRID_COLS = 4;
    const CELL_W = 70;
    const GAP_X = 38 / 3;
    const ROW_H = 71;
    const GAP_Y = 11;
    const SLIDER_H = 72;
    const MEDIA_S = 153;
    const MEDIA_H = ROW_H * 2 + GAP_Y;   // 153, the player spans two rows

    let grid = null;               // St.Widget with a FixedLayout inside .mac-cc
    let gridLayout = [];           // [{id, span, col, row}] — explicit cells
    let layoutSettings = null;     // Gio.Settings, or false when unavailable
    let editMode = false;
    let editLabel = null;          // the "Edit Controls" St.Label
    let editLabelText = '';
    let drawer = null;
    const badges = new Map();      // pod actor -> overlay (edit mode only)
    const geometry = new Map();    // pod id -> {x, y, w, h}
    /* Blocks that the drawer has just put back into the grid: they appear at
     * their own size and are never resized in front of you. */
    const freshPods = new Set();
    const droppedRows = [];

    const colX = (c) => Math.round(c * (CELL_W + GAP_X));
    const spanW = (n) => Math.round(n * CELL_W + (n - 1) * GAP_X);

    function layoutDefs() {
        return {
            wifi: {kind: 'toggle', span: 2, actor: ext._wifi, name: 'Wi-Fi'},
            media: {kind: 'media', span: 2, actor: ext._mediaTile, name: tr('media', 'Player')},
            bluetooth: {kind: 'toggle', span: 2, actor: ext._bt, name: 'Bluetooth'},
            night: {kind: 'toggle', span: 2, actor: ext._night, name: tr('night', 'Luce notturna')},
            stage: {kind: 'circle', span: 1, actor: ext._stage, name: tr('stage', 'Stage Manager')},
            mirror: {kind: 'circle', span: 1, actor: ext._mirror, name: tr('mirror', 'Mirroring')},
            dark: {kind: 'circle', span: 1, actor: ext._dark, name: tr('dark', 'Dark Mode')},
            shot: {kind: 'circle', span: 1, actor: ext._shot, name: tr('shot', 'Screenshot')},
            focus: {kind: 'toggle', span: 2, actor: ext._dnd, name: tr('focus', 'Focus')},
            display: {kind: 'slider', span: 4, actor: ext._display, name: tr('display', 'Display')},
            sound: {kind: 'slider', span: 4, actor: ext._sound, name: tr('sound', 'Suono')},
        };
    }
    // The panel exactly as it ships: every block has its own cell, so a drag
    // can drop a pod where the pointer left it instead of everything reflowing
    // through a first-fit packing (which is what made "move" look broken: the
    // block jumped back to a computed slot as soon as it was released).
    const DEFAULT_LAYOUT = [
        {id: 'wifi', span: 2, col: 0, row: 0},
        {id: 'media', span: 2, col: 2, row: 0},
        {id: 'bluetooth', span: 2, col: 0, row: 1},
        {id: 'night', span: 2, col: 0, row: 2},
        {id: 'stage', span: 1, col: 2, row: 2},
        {id: 'mirror', span: 1, col: 3, row: 2},
        {id: 'dark', span: 1, col: 0, row: 3},
        {id: 'shot', span: 1, col: 1, row: 3},
        {id: 'focus', span: 2, col: 2, row: 3},
        {id: 'display', span: 4, col: 0, row: 4},
        {id: 'sound', span: 4, col: 0, row: 5},
    ];

    /* Footprint of a block in cells. */
    function spanOf(def, it) {
        const sx = def.kind === 'slider' ? GRID_COLS
            : def.kind === 'media' ? 2
                : def.kind === 'toggle' ? (it.span === 1 ? 1 : 2) : 1;
        const sy = def.kind === 'media' ? 2 : 1;
        return {sx, sy};
    }

    /* Which cells the other blocks already own (`skipId` leaves one out, which
     * is what a drag needs: a block does not collide with its own old place). */
    function occupancy(skipId = null) {
        const defs = layoutDefs();
        const occ = [];
        for (const it of gridLayout) {
            if (it.id === skipId)
                continue;
            const def = defs[it.id];
            if (!def || !def.actor || !Number.isInteger(it.col) || !Number.isInteger(it.row))
                continue;
            const {sx, sy} = spanOf(def, it);
            for (let dy = 0; dy < sy; dy++) {
                if (!occ[it.row + dy])
                    occ[it.row + dy] = [];
                for (let dx = 0; dx < sx; dx++)
                    occ[it.row + dy][it.col + dx] = it.id;
            }
        }
        return occ;
    }

    function isFree(occ, r, c, sx, sy) {
        if (c < 0 || r < 0 || c + sx > GRID_COLS)
            return false;
        for (let dy = 0; dy < sy; dy++)
            for (let dx = 0; dx < sx; dx++)
                if (occ[r + dy] && occ[r + dy][c + dx])
                    return false;
        return true;
    }

    function firstFree(occ, sx, sy) {
        for (let r = 0; r < 200; r++)
            for (let c = 0; c + sx <= GRID_COLS; c++)
                if (isFree(occ, r, c, sx, sy))
                    return {row: r, col: c};
        return {row: 0, col: 0};
    }

    /* The layout is an ORDER, not a bag of cells: the blocks are packed in
     * reading order into the first slot each one fits. That is what keeps the
     * panel compact — a hole closes by itself, and the player (two rows tall)
     * can never be dumped at the bottom while a place higher up is empty. */
    function packOrder(order) {
        const defs = layoutDefs();
        const occ = [];
        const cells = new Map();
        for (const id of order) {
            const def = defs[id];
            const it = gridLayout.find((e) => e.id === id);
            if (!def || !it)
                continue;
            const {sx, sy} = spanOf(def, it);
            const slot = firstFree(occ, sx, sy);
            for (let dy = 0; dy < sy; dy++) {
                if (!occ[slot.row + dy])
                    occ[slot.row + dy] = [];
                for (let dx = 0; dx < sx; dx++)
                    occ[slot.row + dy][slot.col + dx] = id;
            }
            cells.set(id, {col: slot.col, row: slot.row});
        }
        return cells;
    }

    /* Reading order of the saved cells; `skipId` leaves one block out. */
    function readingOrder(skipId = null) {
        const defs = layoutDefs();
        return gridLayout
            .filter((it) => it.id !== skipId && defs[it.id] && defs[it.id].actor)
            .slice()
            .sort((a, b) => ((a.row ?? 0) - (b.row ?? 0)) || ((a.col ?? 0) - (b.col ?? 0)))
            .map((it) => it.id);
    }

    /* Packed placement, written back so what you see is what is saved. */
    function packGrid() {
        const order = readingOrder();
        const cells = packOrder(order);
        const defs = layoutDefs();
        const out = [];
        for (const id of order) {
            const it = gridLayout.find((e) => e.id === id);
            const def = defs[id];
            const c = cells.get(id);
            if (!it || !def || !c)
                continue;
            it.col = c.col;
            it.row = c.row;
            const {sx, sy} = spanOf(def, it);
            out.push({id, def, spanX: sx, spanY: sy, col: c.col, row: c.row});
        }
        return out;
    }

    /* The packed layout READ-ONLY: same maths as packGrid, but it does not
     * write the cells back. A drag needs this picture once, when the hand
     * grabs a block: re-packing and re-writing the layout on every pointer
     * sample was what made a block carried around the middle of the panel
     * stutter, and because the pack moved the saved cells under it, it was
     * also what made the drop land one cell off now and then. */
    function packedSnapshot(skipId = null) {
        const defs = layoutDefs();
        const order = readingOrder(skipId);
        const cells = packOrder(order);
        const out = [];
        for (const id of order) {
            const it = gridLayout.find((e) => e.id === id);
            const def = defs[id];
            const c = cells.get(id);
            if (!it || !def || !def.actor || !c)
                continue;
            const {sx, sy} = spanOf(def, it);
            out.push({id, def, spanX: sx, spanY: sy, col: c.col, row: c.row});
        }
        return out;
    }

    /* A pill and a round block are the same pod seen at two sizes: at span 1 the
     * text block is hidden and the whole pod becomes the target, like the four
     * round buttons (`.mac-tile-sq` in the CSS gives it the 70px box the
     * stylesheet otherwise forces to 153). Switching between the two is one
     * single motion of the same glass — it shrinks, the disc grows into it and
     * the two lines of text fade — instead of the pod snapping to the new size
     * while everything around it slides. */
    const MORPH_MS = 240;
const MORPH_JIGGLE = 0.04;   // the wobble when a block turns pill <-> circle
    const MORPH_EASE = Clutter.AnimationMode.EASE_OUT_CUBIC;
    /* The shape change is a piece of glass being poured into another mould: it
     * overshoots its target a little and comes back. Used only while morphing,
     * never on a plain layout pass. */
    const MORPH_POUR = Clutter.AnimationMode.EASE_OUT_BACK;
    /* How many px the glass slides while it changes shape (it comes in from the
     * side the material is going and settles). */
    const MORPH_SLIDE = 8;
    /* How far the two lines travel while they dissolve (and come back from). */
    const TEXT_SLIDE = 16;
    function fitToggle(t, span, animate = false) {
        try {
            const sq = span === 1;
            const w = sq ? CELL_W : spanW(2);
            const h = sq ? CELL_W : ROW_H;
            /* Only a real switch animates: the first layout, or a pod that is
             * already the right shape, is placed at once. */
            const morph = animate && t._macSqSpan !== undefined &&
                t._macSqSpan !== span && !!(t.get_stage && t.get_stage());
            t._macSqSpan = span;
            const size = (a, aw, ah) => {
                if (!a)
                    return;
                if (morph) {
                    try {
                        a.ease({width: aw, height: ah, duration: MORPH_MS, mode: MORPH_POUR});
                        return;
                    } catch (e) { /* no transition on this actor: set it */ }
                }
                a.set_size(aw, ah);
            };
            const pos = (a, ax, ay) => {
                if (!a)
                    return;
                if (morph) {
                    try {
                        a.ease({x: ax, y: ay, duration: MORPH_MS, mode: MORPH_POUR});
                        return;
                    } catch (e) { /* no transition on this actor: set it */ }
                }
                a.set_position(ax, ay);
            };
            /* The glass itself slides: the whole pod drifts in from the side the
             * shape is going (applyGrid has zeroed the translation just before
             * calling here, and the cell never moves), so the Liquid Glass
             * surface is carried into its new outline instead of only being
             * resized in place. `sq` is the shape it is becoming. */
            if (morph) {
                t.translation_x = sq ? MORPH_SLIDE : -MORPH_SLIDE;
                try {
                    t.ease({
                        translation_x: 0,
                        duration: MORPH_MS,
                        mode: MORPH_POUR,
                    });
                } catch (e) { t.translation_x = 0; }
            }
            size(t, w, h);
            size(t.shape, w, h);
            if (sq)
                t.add_style_class_name('mac-tile-sq');
            else
                t.remove_style_class_name('mac-tile-sq');
            if (t.textBtn) {
                const btn = t.textBtn;
                if (morph) {
                    btn.remove_all_transitions();
                    if (sq) {
                        // The two lines slide out towards their own side while
                        // they dissolve, so the text leaves the closing pill
                        // instead of blinking off in place.
                        btn.ease({
                            opacity: 0,
                            translation_x: TEXT_SLIDE,
                            duration: MORPH_MS - 40,
                            mode: MORPH_EASE,
                            onComplete: () => {
                                if (t._macSqSpan !== 1)
                                    return;
                                btn.visible = false;
                                btn.translation_x = 0;
                            },
                        });
                    } else {
                        btn.visible = true;
                        btn.opacity = 0;
                        btn.translation_x = TEXT_SLIDE;
                        btn.ease({
                            opacity: 255,
                            translation_x: 0,
                            duration: MORPH_MS - 40,
                            delay: 40,
                            mode: MORPH_EASE,
                        });
                    }
                } else {
                    btn.visible = !sq;
                    btn.opacity = 255;
                    btn.translation_x = 0;
                }
            }
            if (sq) {
                // The disc IS the pod here: the whole circle toggles, as on
                // the round buttons, instead of a 38px dot in the middle.
                size(t.bubble, w, h);
                pos(t.bubble, 0, 0);
                if (t.shape) {
                    t.shape.translation_x = 0;
                    t.shape.scale_x = 1;
                    t.shape.scale_y = 1;
                }
                sqGlyph(t, true, morph);
                t._macPodRadius = 35;
                t._macPodRadiusX = 35;
            } else {
                const tw = w - 65 - (graficaMac ? 18 : 0);
                if (t.textBtn) {
                    t.textBtn.set_size(tw, h);
                    t.textBtn.set_position(62, 0);
                }
                if (t.textBox)
                    t.textBox.set_size(tw, h);
                for (const l of [t.titleLabel, t.subLabel])
                    l && (l.width = tw);
                size(t.bubble, 38, 38);
                pos(t.bubble, 17, Math.round((h - 38) / 2));
                if (t.shape)
                    t.shape.translation_x = 3;
                sqGlyph(t, false, morph);
                t._macPodRadius = 35.5;
                t._macPodRadiusX = 35.5;
            }
            t._macPodExpX = 2.88;
            t._macPodExpY = 1.9;
            /* Pill <-> circle: the block has just changed shape, so it gets the
             * same wobble as a press, on its own, right now. `morph` is true
             * ONLY on a real shape change: using `animate` made every block in
             * the panel wobble on any layout pass (a drop, an add), which is
             * exactly the "they all dance" of the release. */
            if (morph && t)
                jiggle(t, {amp: MORPH_JIGGLE, response: 0.30, damping: 0.30});
        } catch (e) { fail(e, 'fit toggle'); }
    }

    /* The symbol of a shrunk pill has to be the symbol of a round block: the
     * circles carry their icon at 30px (`.mac-circle .mac-icon`), while the
     * animated glyphs of the pills are drawn at 26px and scaled 0.92. Same size
     * here, same animations (the glyph actor is the very same one), and the
     * shape is told to paint the circle state instead of the little disc. */
    const SQ_GLYPH = 30 / 26;
    function sqGlyph(t, sq, animate = false) {
        try {
            const g = t && t.bubble && t.bubble.get_child && t.bubble.get_child();
            if (g) {
                g.set_pivot_point(0.5, 0.5);
                const s = sq ? SQ_GLYPH : SYMBOL_SCALE;
                if (animate) {
                    try {
                        g.ease({scale_x: s, scale_y: s, duration: MORPH_MS, mode: MORPH_EASE});
                    } catch (e) { g.scale_x = g.scale_y = s; }
                } else {
                    g.scale_x = g.scale_y = s;
                }
            }
            if (t && t.shape) {
                t.shape._macSq = sq;
                t.shape.queue_repaint?.();
            }
        } catch (e) { /* no glyph yet */ }
    }

    const itemHeight = (p) => p.def.kind === 'media' ? MEDIA_H
        : p.def.kind === 'slider' ? SLIDER_H
            : (p.def.kind === 'circle' || p.spanX === 1) ? CELL_W : ROW_H;

    /* Rows are as tall as their content, not always 73: a slider is 65 and used
     * to sit 12px under the row above, so the vertical rhythm has to come from
     * the real heights or the sliders end up 8px further apart. */
    function rowMetrics(placed) {
        const heights = [];
        // The row list has to reach the LAST row in use, not the last non-empty
        // one: a block dropped in a row of its own (an empty row above it) used
        // to land at y=0, on top of everything.
        let maxRow = -1;
        for (const p of placed) {
            maxRow = Math.max(maxRow, p.row + (p.spanY > 1 ? p.spanY - 1 : 0));
            // A block that spans rows already covers them: two 73px rows are
            // exactly the player's 158, so counting it again would add a row.
            if (p.spanY > 1)
                continue;
            heights[p.row] = Math.max(heights[p.row] || 0, itemHeight(p));
        }
        const tops = [];
        let acc = 0;
        for (let r = 0; r <= maxRow; r++) {
            tops[r] = acc;
            acc += (heights[r] || ROW_H) + GAP_Y;
        }
        return {heights, tops};
    }

    function applyGrid(animate = false) {
        if (!grid)
            return;
        try {
            geometry.clear();
            const placed = packGrid();
            const {heights, tops} = rowMetrics(placed);
            let bottom = 0;
            for (const p of placed) {
                const a = p.def.actor;
                if (!a)
                    continue;
                let w = spanW(p.spanX);
                let h = ROW_H;
                if (p.def.kind === 'media') {
                    w = MEDIA_S;
                    h = MEDIA_S;
                } else if (p.def.kind === 'slider') {
                    w = spanW(GRID_COLS);
                    h = SLIDER_H;
                } else if (p.def.kind === 'circle' || p.spanX === 1) {
                    w = CELL_W;
                    h = CELL_W;
                }
                // A block that spans rows (the player) is centred in the rows
                // it covers, not in the first one: centring a 153px square in a
                // 73px row put it at -40, i.e. 40px above the panel, where it
                // was clipped by the glass. The rows it spans are exactly 158
                // (73 + 12 + 73), so it lands 2px inside them.
                const top = tops[p.row] || 0;
                let slotH = heights[p.row] || ROW_H;
                if (p.spanY > 1) {
                    const last = p.row + p.spanY - 1;
                    slotH = tops[last] !== undefined
                        ? tops[last] + (heights[last] || ROW_H) - top
                        : MEDIA_H;
                }
                const y = top + Math.max(0, Math.round((slotH - h) / 2));
                if (a.get_parent() !== grid) {
                    a.get_parent()?.remove_child(a);
                    grid.add_child(a);
                }
                // Cleared BEFORE the morph: fitToggle uses the translation to
                // slide the glass into its new shape.
                a.translation_x = 0;
                a.translation_y = 0;
                /* The id lives on the pod ALL the time, not only in the editor:
                 * the press handler finds the pod through it, and a pod you
                 * cannot name is a pod you cannot pull. */
                attachDrag(p.id, a);
                if (p.def.kind === 'toggle')
                    fitToggle(a, p.spanX, animate && !freshPods.has(p.id));
                else if (p.def.kind === 'circle') {
                    a.set_size(CELL_W, CELL_W);
                    a.shape?.set_size(CELL_W, CELL_W);
                    a.button?.set_size(CELL_W, CELL_W);
                } else if (p.def.kind === 'media') {
                    a.set_size(MEDIA_S, MEDIA_S);
                    a.shape?.set_size(MEDIA_S, MEDIA_S);
                } else if (p.def.kind === 'slider') {
                    a.set_size(w, h);
                    a.shape?.set_size(w, h);
                }
                const x = colX(p.col);
                if (animate && !badges.has(a))
                    a.ease({x, y, duration: 190, mode: EASE});
                else
                    a.set_position(x, y);
                geometry.set(p.id, {x, y, w, h});
                bottom = Math.max(bottom, y + h);
            }
            // A block that is not in the list leaves the grid entirely, so no
            // stale glass region is left behind.
            for (const [id, def] of Object.entries(layoutDefs())) {
                const a = def.actor;
                if (!a || placed.some((p) => p.id === id))
                    continue;
                if (a.get_parent() === grid)
                    grid.remove_child(a);
            }
            freshPods.clear();
            grid.height = bottom;
            if (editMode)
                rebuildBadges();
        } catch (e) { fail(e, 'apply grid'); }
    }

    function layoutStore() {
        if (layoutSettings !== null)
            return layoutSettings || null;
        try {
            const file = GLib.filename_from_uri(import.meta.url)[0];
            const dir = GLib.build_filenamev([GLib.path_get_dirname(file), 'schemas']);
            const src = Gio.SettingsSchemaSource.new_from_directory(
                dir, Gio.SettingsSchemaSource.get_default(), false);
            const schema = src && src.lookup(GRID_SCHEMA_ID, true);
            layoutSettings = schema ? new Gio.Settings({settings_schema: schema}) : false;
            if (!schema)
                warn('layout schema missing, using the json fallback');
        } catch (e) {
            fail(e, 'layout schema');
            layoutSettings = false;
        }
        return layoutSettings || null;
    }
    const layoutFile = () => GLib.build_filenamev([GLib.get_user_config_dir(), 'macos-cc-layout.json']);

    function readLayout() {
        let raw = '';
        try {
            const s = layoutStore();
            if (s)
                raw = s.get_string('layout');
            else if (GLib.file_test(layoutFile(), GLib.FileTest.EXISTS))
                raw = String(GLib.file_get_contents(layoutFile())[1]);
        } catch (e) { raw = ''; }
        try {
            const parsed = JSON.parse(raw || '[]');
            const defs = layoutDefs();
            const seen = new Set();
            const out = [];
            if (Array.isArray(parsed)) {
                for (const it of parsed) {
                    if (!it || !defs[it.id] || seen.has(it.id))
                        continue;
                    seen.add(it.id);
                    const want = Number(it.span) >= 1 && Number(it.span) <= 4
                        ? Math.round(Number(it.span)) : defs[it.id].span;
                    // A layout written before cells existed has no col/row: -1
                    // means "put it in the first free slot", as it used to.
                    const col = Number.isInteger(it.col) && it.col >= 0 && it.col < GRID_COLS
                        ? it.col : -1;
                    const row = Number.isInteger(it.row) && it.row >= 0 && it.row < 200
                        ? it.row : -1;
                    out.push({id: it.id, span: want, col, row});
                }
            }
            if (out.length)
                return out;
        } catch (e) { warn(`layout parse: ${e && (e.message || e)}`); }
        return DEFAULT_LAYOUT.map((it) => ({...it}));
    }

    function writeLayout() {
        const raw = JSON.stringify(gridLayout);
        try {
            const s = layoutStore();
            if (s)
                s.set_string('layout', raw);
            else
                GLib.file_set_contents(layoutFile(), raw);
        } catch (e) { fail(e, 'layout save'); }
    }

    function applyGridEdit() {
        writeLayout();
        applyGrid(true);
        /* The drawer is rebuilt, not just refreshed, and one of its own buttons
         * is usually the actor that started this call: destroying it inside its
         * click handler left the shell with a detached actor mid-signal. The
         * rebuild waits for the next iteration, once the click is over. */
        if (editMode)
            delay(0).then(() => { if (editMode) buildDrawer(true); });
        else
            buildDrawer(false);
    }

    function addItem(id) {
        if (gridLayout.some((it) => it.id === id))
            return;
        const def = layoutDefs()[id];
        if (!def || !def.actor)
            return;
        /* The block comes in from the piece that was pressed: it is put on the
         * grid at that very point and then slides into its cell, so adding a
         * block reads as moving that piece up into the Control Center. */
        let from = null;
        const piece = previewAt.get(id);
        if (piece && grid) {
            try {
                const [px, py] = piece.get_transformed_position();
                const [gx, gy] = grid.get_transformed_position();
                from = {x: Math.round(px - gx), y: Math.round(py - gy)};
            } catch (e) { from = null; }
        }
        freshPods.add(id);
        const it = {id, span: def.kind === 'toggle' ? 2 : 1, col: -1, row: -1};
        const {sx, sy} = spanOf(def, it);
        const slot = firstFree(occupancy(), sx, sy);
        it.col = slot.col;
        it.row = slot.row;
        gridLayout.push(it);
        if (from) {
            try {
                def.actor.set_position(from.x, from.y);
                def.actor.opacity = 0;
                applyGridEdit();
                def.actor.ease({opacity: 255, duration: 200, mode: EASE});
                if (editMode)
                    mutePods(true);
                return;
            } catch (e) { /* placed without the slide */ }
        }
        applyGridEdit();
        if (editMode)
            mutePods(true);
    }

    function removeItem(id) {
        const i = gridLayout.findIndex((it) => it.id === id);
        if (i < 0)
            return;
        gridLayout.splice(i, 1);
        applyGridEdit();
    }

    function toggleSpan(id) {
        const it = gridLayout.find((e) => e.id === id);
        if (!it)
            return;
        it.span = it.span === 1 ? 2 : 1;
        applyGridEdit();
    }

    /* Back to the panel Apple ships: every block present, in its original
     * place. Written at once, so it survives a close and a reboot like any
     * other edit. */
    function resetLayout() {
        gridLayout = DEFAULT_LAYOUT.map((it) => ({...it}));
        applyGridEdit();
    }

    /* The cells a drop would produce, without touching the saved layout: the
     * dragged block is inserted at that point of the reading order and the
     * whole list is packed again, so the neighbours shift by one and nothing is
     * left behind in a hole. Used for the live preview and for the commit, so
     * what you see during the drag is exactly what you get. */
    function previewCells(id, targetCol, targetRow, base = null) {
        const defs = layoutDefs();
        const draggedIt = gridLayout.find((e) => e.id === id);
        if (!draggedIt || !defs[id])
            return null;
        const ds = spanOf(defs[id], draggedIt);
        const dragArea = ds.sx * ds.sy;
        /* `base` is the drag's frozen picture of the other blocks: the same
         * list every time, so a move of three pixels cannot reorder anything
         * by itself. Without it (a drop) it is taken now. */
        const others = base || packedSnapshot(id);
        const order = others.map((p) => p.id);
        let idx = others.length;
        for (let i = 0; i < others.length; i++) {
            const p = others[i];
            const r = p.row;
            const c = p.col;
            // Dropped on a block: the two swap places. A block at least as big
            // as the target slides in front of it (it takes that place); a
            // smaller one goes behind it, otherwise the big one would be the
            // one that moves and the drop would look like nothing happened.
            const covers = targetRow >= r && targetRow < r + p.spanY &&
                targetCol >= c && targetCol < c + p.spanX;
            if (covers) {
                idx = dragArea >= p.spanX * p.spanY ? i : i + 1;
                break;
            }
            if (r > targetRow || (r === targetRow && c > targetCol)) {
                idx = i;
                break;
            }
        }
        order.splice(idx, 0, id);
        return packOrder(order);
    }

    /* Pixel position of every block for a set of cells: same maths as
     * applyGrid, used to move the neighbours during the drag. */
    function cellPositions(cells) {
        const defs = layoutDefs();
        const placed = [];
        for (const it of gridLayout) {
            const def = defs[it.id];
            const c = cells.get(it.id);
            if (!def || !def.actor || !c)
                continue;
            const {sx, sy} = spanOf(def, it);
            placed.push({id: it.id, def, spanX: sx, spanY: sy, col: c.col, row: c.row});
        }
        const {heights, tops} = rowMetrics(placed);
        const out = new Map();
        for (const p of placed) {
            const h = p.def.kind === 'media' ? MEDIA_S
                : p.def.kind === 'slider' ? SLIDER_H
                    : p.spanX === 1 ? CELL_W : ROW_H;
            const top = tops[p.row] || 0;
            let slotH = heights[p.row] || ROW_H;
            if (p.spanY > 1) {
                const last = p.row + p.spanY - 1;
                slotH = tops[last] !== undefined
                    ? tops[last] + (heights[last] || ROW_H) - top
                    : MEDIA_H;
            }
            out.set(p.id, {x: colX(p.col), y: top + Math.max(0, Math.round((slotH - h) / 2))});
        }
        return out;
    }

    /* Live reorder: everyone except the block in your hand slides to the cell
     * the drop would give them. */
    function showPreview(cells, skipActor) {
        const pos = cellPositions(cells);
        for (const [id, p] of pos) {
            const def = layoutDefs()[id];
            const a = def && def.actor;
            if (!a || a === skipActor)
                continue;
            // A couple of pixels of travel is enough to show the block moved:
            // with the frozen grid below, the hit-test is cheap and precise.
            if (Math.round(a.x) === Math.round(p.x) && Math.round(a.y) === Math.round(p.y))
                continue;
            try {
                a.ease({x: p.x, y: p.y, duration: 130, mode: EASE});
                const ov = badges.get(a);
                if (ov) {
                    ov.remove_all_transitions();
                    ov.ease({x: p.x, y: p.y, duration: 130, mode: EASE});
                }
            } catch (e) {}
        }
    }

    /* The cell under the centre of the block being dragged. During a drag the
     * rows come from the frozen picture taken at the grab: the grid must not
     * move under the block while it is being carried over it. */
    function targetCell(actor, base = null, metrics = null) {
        const cx = actor.x + actor.width / 2;
        const cy = actor.y + actor.height / 2;
        const snap = base || (drag && drag.snap) || packedSnapshot(actor._macPodId);
        const {heights, tops} = metrics || (drag && drag.metrics) || rowMetrics(snap);
        const rows = Math.max(1, heights.length);
        const rowTop = (r) => tops[r] !== undefined
            ? tops[r]
            : (tops[rows - 1] || 0) + (heights[rows - 1] || ROW_H) + GAP_Y * (r - rows + 1);
        let row = 0;
        let bestDy = Infinity;
        for (let r = 0; r <= rows + 1; r++) {
            const dy = Math.abs(cy - (rowTop(r) + (heights[r] || ROW_H) / 2));
            if (dy < bestDy) {
                bestDy = dy;
                row = r;
            }
        }
        const col = Math.round((cx - CELL_W / 2) / (CELL_W + GAP_X));
        return {col: Math.max(0, Math.min(GRID_COLS - 1, col)), row};
    }

    function updateTarget(force = false) {
        if (!drag)
            return;
        /* A cell only changes once the block has travelled a good part of it:
         * hit-testing on every sample of the pointer was pure waste, and right
         * on a boundary it also made the neighbours flicker between two cells.
         * Three pixels of dead zone kills both without any feel of lag. */
        if (!force && Math.abs(drag.actor.x - drag.tx) < 3 &&
            Math.abs(drag.actor.y - drag.ty) < 3)
            return;
        drag.tx = drag.actor.x;
        drag.ty = drag.actor.y;
        const t = targetCell(drag.actor, drag.snap, drag.metrics);
        if (drag.target && drag.target.col === t.col && drag.target.row === t.row)
            return;
        drag.target = t;
        const cells = previewCells(drag.id, t.col, t.row, drag.snap);
        if (cells) {
            drag.preview = cells;
            showPreview(cells, drag.actor);
        }
    }

    /* Drop a block on a cell. If that cell is taken, the nearest free one is
     * used: the block lands where the hand left it instead of jumping to a
     * computed packing slot, and nothing else moves. */
    function editOverlay(id, def) {
        const g = geometry.get(id) || {w: 70, h: 70};
        const ov = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: g.w,
            height: g.h,
        });
        const del = new St.Button({
            label: '−',
            style_class: 'mac-edit-badge',
            can_focus: false,
            reactive: true,
        });
        del.set_position(4, 4);
        // Handled on press and stopped there: no 'clicked', so the pod below
        // never sees the press either.
        del.connect('button-press-event', () => { removeItem(id); return Clutter.EVENT_STOP; });
        ov.add_child(del);
        if (def.kind === 'toggle') {
            const rz = new St.Button({
                label: '⇥',
                style_class: 'mac-edit-resize',
                can_focus: false,
                reactive: true,
            });
            rz.set_position(Math.max(0, g.w - 26), Math.max(0, g.h - 26));
            rz.connect('button-press-event', () => { toggleSpan(id); return Clutter.EVENT_STOP; });
            ov.add_child(rz);
        }
        return ov;
    }

    /* Dragging is tracked by hand: Clutter's DragAction is gone from the Clutter
     * this shell ships ("DragAction is not a constructor"). A drag starts either
     * from the stage press handler or, more reliably, from the pointer watch that
     * runs while the panel is in edit mode. */
    let drag = null;   // {id, actor, sx, sy, ox, oy, moved, stageId}

    function startDragAt(pod, x, y) {
        try {
            /* The grid the drop will land in, frozen now: the block is grabbed
             * in one layout and carried over it, instead of every pointer sample
             * re-packing (and rewriting) the panel under itself. */
            const snap = packedSnapshot(pod._macPodId);
            drag = {
                id: pod._macPodId, actor: pod, sx: x, sy: y,
                ox: pod.x, oy: pod.y, moved: false, stageId: 0, watchId: 0,
                target: null, preview: null,
                snap, metrics: rowMetrics(snap),
                tx: pod.x, ty: pod.y, px: x, py: y,
                lastX: x, lastY: y,
            };
            /* The block is pulled from the point you grabbed: the pivot sits
             * under the finger, so the stretch grows away from it instead of
             * sliding the block out from under the pointer. */
            try {
                const gw = Math.max(1, pod.width);
                const gh = Math.max(1, pod.height);
                pod.set_pivot_point(
                    Math.min(1, Math.max(0, (x - pod.x) / gw)),
                    Math.min(1, Math.max(0, (y - pod.y) / gh)));
                pod.remove_all_transitions();
            } catch (e) { /* ignore */ }
            /* Grabbed: the block keeps its own shape. It will stretch only
             * while it is actually moving (see dragTo). */
            drag.pull = 0;
            drag.ux = 1;
            drag.uy = 0;
            drag.lastMs = GLib.get_monotonic_time() / 1000;
            drag.lastX = x;
            drag.lastY = y;
            try {
                pod.scale_x = 1;
                pod.scale_y = 1;
            } catch (e) { /* ignore */ }
            grid.set_child_above_sibling(pod, null);
            const ov = badges.get(pod);
            if (ov)
                grid.set_child_above_sibling(ov, null);
            /* If the release never arrives (the pointer left the shell, the menu
             * was closed mid-drag, a grab ate the event), the drag used to stay
             * armed forever and every later press was swallowed. */
            /* The shape decays on its own clock: it must not depend on the hand
             * sending another event, which is what kept it stretched. */
            drag.pullId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                if (!drag || !drag.pullId)
                    return GLib.SOURCE_REMOVE;
                return decayPull(drag);
            });
            drag.watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15000, () => {
                if (drag && drag.watchId) {
                    drag.watchId = 0;
                    endDrag();
                }
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) { fail(e, 'drag start'); }
    }

    function beginDrag(id, actor, ev) {
        const [x, y] = ev.get_coords();
        actor._macPodId = actor._macPodId || id;
        startDragAt(actor, x, y);
        return Clutter.EVENT_STOP;
    }
    /* Writes the current pull on the actor: scaled ALONG the movement, squeezed
     * across it. Separate from the input because a timer also calls it while
     * the hand is still, so the block goes back to its own shape by itself. */
    function applyPull(d) {
        if (!d)
            return;
        const s = DRAG_STRETCH * d.pull;
        /* A pod pulled outside the editor is held down at the same time: the
         * stretch rides on the pressed scale, otherwise writing 1 + s would
         * flick it back to full size with the finger still on it. */
        const base = d.base ?? 1;
        try {
            d.actor.scale_x = base * (1 + s * (d.ux - DRAG_CROSS * d.uy));
            d.actor.scale_y = base * (1 + s * (d.uy - DRAG_CROSS * d.ux));
        } catch (e) { /* actor already gone */ }
    }

    /* Held with no movement for a frame: the pull fades. This is what makes the
     * block settle under a finger that stopped, instead of staying stretched
     * just because the pointer is still far from where it grabbed. */
    function decayPull(d) {
        if (!d)
            return GLib.SOURCE_REMOVE;
        const idleMs = GLib.get_monotonic_time() / 1000 - d.lastMs;
        if (idleMs > 24)
            d.pull += (0 - d.pull) * DRAG_DOWN;
        if (d.pull < 0.002)
            d.pull = 0;
        applyPull(d);
        return GLib.SOURCE_CONTINUE;
    }

    /* The actual movement, shared by the event path and the pointer poll. */
    function dragTo(x, y) {
        if (!drag)
            return;
        /* The stage event and the per-frame pointer read report the same
         * sample: the second one has nothing to add, and doing the whole move
         * twice per frame was half of the work for no visible gain. */
        if (drag.px === x && drag.py === y)
            return;
        drag.px = x;
        drag.py = y;
        const dx = x - drag.sx;
        const dy = y - drag.sy;
        if (!drag.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3))
            drag.moved = true;
        if (!drag.moved)
            return;
        drag.actor.set_position(drag.ox + Math.round(dx), drag.oy + Math.round(dy));
        const ov = badges.get(drag.actor);
        if (ov)
            ov.set_position(drag.actor.x, drag.actor.y);
        // Live reorder: the neighbours slide out of the way as you move.
        updateTarget();
        /* The pull follows the SPEED of the hand (px/s), like a slider's
         * rubber band: moving fast stretches the block along the movement and
         * squeezes it across, standing still lets it settle back to its own
         * shape even with the finger still on it. `drag.pull` is smoothed so a
         * frame hiccup cannot flick the shape, and it falls faster than it
         * rises so it never looks sticky. Written AFTER updateTarget(), which
         * touches the layout, so nothing can wipe it in the same frame. */
        const nowMs = GLib.get_monotonic_time() / 1000;
        const dtS = Math.max(1, nowMs - drag.lastMs) / 1000;
        const vx = (x - drag.lastX) / dtS;
        const vy = (y - drag.lastY) / dtS;
        const speed = Math.hypot(vx, vy);
        drag.lastMs = nowMs;
        drag.lastX = x;
        drag.lastY = y;
        if (speed > 40) {
            drag.ux = Math.abs(vx) / speed;
            drag.uy = Math.abs(vy) / speed;
        }
        const target = Math.min(1, speed / DRAG_SPEED_FULL);
        drag.pull += (target - drag.pull) * (target > drag.pull ? DRAG_UP : DRAG_DOWN);
        applyPull(drag);
    }

    function dragEvent(ev) {
        const type = ev.type();
        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            const [x, y] = ev.get_coords();
            dragTo(x, y);
            return drag.moved ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            endDrag();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    function endDrag() {
        const d = drag;
        drag = null;
        if (!d)
            return;
        try {
            if (d.stageId)
                global.stage.disconnect(d.stageId);
        } catch (e) {}
        try {
            if (d.watchId)
                GLib.source_remove(d.watchId);
        } catch (e) {}
        try {
            if (d.pullId)
                GLib.source_remove(d.pullId);
        } catch (e) {}

        /* Back to rest, then the release jiggle: the block settles with a
         * short wobble instead of snapping to 1. */
        try {
            // Exactly the shape it had before the grab: base scale, pivot back
            // to the centre, so nothing is left squashed when the finger lifts.
            d.actor.remove_all_transitions();
            d.actor.scale_x = 1;
            d.actor.scale_y = 1;
            d.actor.set_pivot_point(0.5, 0.5);
            if (d.moved)
                jiggle(d.actor, {amp: RELEASE_JIGGLE, response: 0.30, damping: 0.28});
        } catch (e) { /* actor already gone */ }

        if (!d.moved) {
            applyGrid(false);   // put it back where it was
            return;
        }
        /* The drop commits the preview that was already on screen: the dragged
         * block takes the cell under its centre and the blocks that made room
         * stay where they slid to. The last few pixels are animated, so the pod
         * settles into its cell instead of snapping. */
        const t = targetCell(d.actor, d.snap, rowMetrics(d.snap));
        const cells = previewCells(d.id, t.col, t.row, d.snap) || d.preview;
        if (!cells) {
            applyGrid(true);
            return;
        }
        const commit = () => {
            for (const it of gridLayout) {
                const c = cells.get(it.id);
                if (c) {
                    it.col = c.col;
                    it.row = c.row;
                }
            }
            applyGridEdit();
        };
        const mine = cellPositions(cells).get(d.id);
        let eased = false;
        if (mine) {
            try {
                d.actor.ease({x: mine.x, y: mine.y, duration: 140, mode: EASE,
                    onComplete: commit});
                const ov = badges.get(d.actor);
                if (ov)
                    ov.ease({x: mine.x, y: mine.y, duration: 140, mode: EASE});
                eased = true;
            } catch (e) { eased = false; }
        }
        if (!eased)
            commit();
    }

    /* ---------- the pull of a pod you press, outside the editor ----------
     * The GTK buttons are pieces of jelly: press one, drag it, and it follows
     * the finger, stretches with the speed of the movement and comes home when
     * you let go. The pods do the same here, with the same stretch the editor
     * uses — and not one cell changes: the piece leaves its place for a moment,
     * the panel stays exactly as it was.
     *   TUG_MAX    soft limit of the pull, in px
     *   TUG_START  travel before a press turns into a pull (a tap stays a tap)
     *   TUG_BACK   time to come home when you let go */
    const TUG_MAX = 62;
    const TUG_START = 5;
    const TUG_BACK = 320;
    const TUG_PRESS = 0.94;   // the pressed scale the stretch rides on

    let tug = null;

    /* Soft limit: the first pixels follow the finger almost one to one, then
     * the pull saturates, so the pod cannot run away from the panel. */
    const soft = (d, max) => d * (max / (max + Math.abs(d)));

    function startTug(pod, x, y) {
        if (!pod || tug)
            return;
        // The sliders are dragged already: pulling the pod while the bar
        // follows the same finger would fight the value change.
        const def = layoutDefs()[pod._macPodId];
        if (def && def.kind === 'slider')
            return;
        try {
            const [ax, ay] = pod.get_transformed_position();
            const gw = Math.max(1, pod.width);
            const gh = Math.max(1, pod.height);
            // Pivot under the finger: the glass gives way there and the far
            // edge is what comes in, like pressing a soft material.
            if (Number.isFinite(ax) && Number.isFinite(ay)) {
                pod.set_pivot_point(
                    Math.min(1, Math.max(0, (x - ax) / gw)),
                    Math.min(1, Math.max(0, (y - ay) / gh)));
            }
            pod.remove_all_transitions();
            tug = {
                actor: pod, sx: x, sy: y,
                tx: pod.translation_x, ty: pod.translation_y,
                moved: false, pull: 0, ux: 1, uy: 0, base: TUG_PRESS,
                lastMs: GLib.get_monotonic_time() / 1000,
                lastX: x, lastY: y, px: x, py: y,
            };
        } catch (e) { tug = null; }
    }

    function tugTo(x, y) {
        if (!tug)
            return;
        if (tug.px === x && tug.py === y) {
            /* Hand still but finger down: the glass lets go of the stretch, so
             * it does not stay deformed just because the pointer stopped. */
            if (tug.moved && tug.pull > 0) {
                tug.pull += (0 - tug.pull) * DRAG_DOWN;
                if (tug.pull < 0.002)
                    tug.pull = 0;
                applyPull(tug);
            }
            return;
        }
        tug.px = x;
        tug.py = y;
        const dx = x - tug.sx;
        const dy = y - tug.sy;
        if (!tug.moved && Math.hypot(dx, dy) > TUG_START)
            tug.moved = true;
        if (!tug.moved)
            return;
        try {
            tug.actor.translation_x = tug.tx + soft(dx, TUG_MAX);
            tug.actor.translation_y = tug.ty + soft(dy, TUG_MAX);
        } catch (e) { return; }
        // Same speed-driven stretch as the editor's reorder.
        const nowMs = GLib.get_monotonic_time() / 1000;
        const dtS = Math.max(1, nowMs - tug.lastMs) / 1000;
        const vx = (x - tug.lastX) / dtS;
        const vy = (y - tug.lastY) / dtS;
        const speed = Math.hypot(vx, vy);
        tug.lastMs = nowMs;
        tug.lastX = x;
        tug.lastY = y;
        if (speed > 40) {
            tug.ux = Math.abs(vx) / speed;
            tug.uy = Math.abs(vy) / speed;
        }
        const target = Math.min(1, speed / DRAG_SPEED_FULL);
        tug.pull += (target - tug.pull) * (target > tug.pull ? DRAG_UP : DRAG_DOWN);
        applyPull(tug);
    }

    function endTug() {
        const t = tug;
        tug = null;
        if (!t)
            return;
        try {
            t.actor.remove_all_transitions();
            if (!t.moved) {
                // A plain press: the shape belongs to the press animation.
                t.actor.translation_x = t.tx;
                t.actor.translation_y = t.ty;
                return;
            }
            // Home with a spring, then the pivot goes back to the middle so the
            // next press, the entrance and the jiggle all start from there.
            t.actor.ease({
                translation_x: t.tx,
                translation_y: t.ty,
                duration: TUG_BACK,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => {
                    try {
                        t.actor.set_pivot_point(0.5, 0.5);
                        t.actor.translation_x = t.tx;
                        t.actor.translation_y = t.ty;
                        t.actor.scale_x = 1;
                        t.actor.scale_y = 1;
                    } catch (e) { /* gone */ }
                },
            });
        } catch (e) { /* gone */ }
    }

    /* Which pod is under the pointer? The press is taken once, on the stage,
     * and resolved here: a pod is built from St.Buttons (the option disc, the
     * text area, the slider) and those children own the press, so hooking each
     * pod separately kept missing it. Picking is the same call the shell uses
     * to decide who gets the click, so this cannot disagree with the pointer. */
    let editStageId = 0;

    function podUnder(actor) {
        for (let a = actor; a; a = a.get_parent()) {
            try {
                if (a._macPodId)
                    return a;
            } catch (e) {}
            if (a === grid)
                break;
        }
        return null;
    }

    function onEditPress(_stage, ev) {
        const t = ev.type();
        if (t !== Clutter.EventType.BUTTON_PRESS && t !== Clutter.EventType.TOUCH_BEGIN)
            return Clutter.EVENT_PROPAGATE;
        if (drag)
            endDrag();   // a release that never arrived
        if (tug)
            endTug();
        let target = null;
        let x = 0;
        let y = 0;
        try {
            [x, y] = ev.get_coords();
            target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        } catch (e) {
            return Clutter.EVENT_PROPAGATE;
        }
        const pod = podUnder(target);
        if (!pod)
            return Clutter.EVENT_PROPAGATE;   // a handle, the drawer, the button…
        if (editMode)
            return beginDrag(pod._macPodId, pod, ev);
        /* Outside the editor a pod is still a piece of jelly: press it and pull
         * it, and it follows the finger and springs back. The press itself is
         * left to the pod, so a plain tap is still a tap. */
        startTug(pod, x, y);
        startPointerWatch();
        return Clutter.EVENT_PROPAGATE;
    }

    function attachDrag(id, actor) {
        try { actor._macPodId = id; } catch (e) { fail(e, 'drag hook'); }
    }

    function detachDrag(actor) {
        try { actor._macPodId = null; } catch (e) {}
    }

    function rebuildBadges() {
        clearBadges();
        if (!editMode)
            return;
        for (const p of packGrid()) {
            const a = p.def.actor;
            if (!a || a.get_parent() !== grid)
                continue;
            const ov = editOverlay(p.id, p.def);
            const g = geometry.get(p.id);
            if (g)
                ov.set_position(g.x, g.y);
            grid.add_child(ov);
            badges.set(a, ov);
            attachDrag(p.id, a);
        }
    }

    function clearBadges() {
        if (drag) {
            // Leaving edit mode / closing: put everything back where it is saved
            // instead of committing a preview that was never dropped.
            const d = drag;
            drag = null;
            try {
                if (d.stageId)
                    global.stage.disconnect(d.stageId);
            } catch (e) {}
            try {
                if (d.watchId)
                    GLib.source_remove(d.watchId);
            } catch (e) {}
        }
        for (const p of packGrid())
            if (p.def.actor)
                detachDrag(p.def.actor);
        for (const [a, ov] of badges) {
            try {
                if (drag && drag.actor === a)
                    drag = null;
                a.translation_x = 0;
                a.translation_y = 0;
            } catch (e) {}
            try { ov.destroy(); } catch (e) {}
        }
        badges.clear();
    }

    /* A block as the drawer offers it: the very silhouette it will have in the
     * grid, at thumbnail size, with its name underneath so nothing has to be
     * guessed from the shape alone. */
    /* The drawer is not a shelf of miniatures: it holds the blocks themselves,
     * at the size they have in the grid, stacked under it. Pressing one is
     * pressing the block. */
    const DRAWER_W = spanW(GRID_COLS);
    const DRAWER_GAP = 12;
    const previewAt = new Map();   // block id -> the piece it is pressed on
    const previewShape = (def) => def.kind === 'circle' ? 'circle'
        : def.kind === 'media' ? 'square'
            : def.kind === 'slider' ? 'bar' : 'pill';
    /* Takes the SHAPE name previewShape() returns (circle, square, bar, pill),
     * not the block kind: comparing against 'media'/'slider' here sent the
     * player and both sliders into the pill's 153x73 cell, which is what left
     * the big pieces cropped and out of place. */
    const previewMetric = (shape) => shape === 'circle' ? {w: CELL_W, h: CELL_W}
        : shape === 'square' ? {w: MEDIA_S, h: MEDIA_S}
            : shape === 'bar' ? {w: DRAWER_W, h: SLIDER_H}
                : {w: spanW(2), h: ROW_H};
    /* The pieces in the drawer ARE the blocks: the very actors that were taken
     * out of the grid, put back on the panel one floor down. Nothing is redrawn
     * or scaled — only the parent changes — so a piece looks exactly like the
     * block it becomes, text and state included. */
    function drawerPiece(id, def) {
        const a = def.actor;
        if (!a)
            return null;
        /* A pod taken out of the grid can still be running the ease that was
         * placing it: left alone it would go on moving inside this cell (the
         * 318px sliders ended up half out of the drawer that way). Every
         * transition is stopped before it is put down here. */
        try { a.remove_all_transitions(); } catch (e) {}
        if (def.kind === 'toggle')
            fitToggle(a, 2, false);      // the shape addItem gives it back
        const {w: pw, h: ph} = previewMetric(previewShape(def));
        const cell = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: pw,
            height: ph,
            x_align: Clutter.ActorAlign.CENTER,
            /* Next to the 153px player a circle is shorter than the row: it
             * stays on the row's centre line instead of hanging from the top. */
            y_align: Clutter.ActorAlign.CENTER,
        });
        try {
            const par = a.get_parent();
            if (par && par !== cell)
                par.remove_child(a);
            a._macPodId = null;          // it is not a block of the grid now
            a.translation_x = 0;
            a.translation_y = 0;
            a.scale_x = 1;
            a.scale_y = 1;
            a.opacity = 255;
            a.set_position(0, 0);
            cell.add_child(a);
        } catch (e) { fail(e, 'drawer piece'); }
        /* In edit mode the pods are muted (their own buttons are switched off),
         * so the press is taken by a transparent button laid exactly on top. */
        const hit = new St.Button({
            style_class: 'mac-add-hit',
            width: pw,
            height: ph,
            reactive: true,
            can_focus: false,
        });
        hit.set_position(0, 0);
        hit.connect('clicked', () => addItem(id));
        cell.add_child(hit);
        previewAt.set(id, a);
        return cell;
    }

    function buildDrawer(on) {
        try {
            if (drawer) {
                /* The pieces in the drawer are the blocks themselves: take them
                 * out first, or they would be destroyed with the box. */
                for (const a of previewAt.values()) {
                    try {
                        const par = a.get_parent();
                        if (par && par !== grid)
                            par.remove_child(a);
                    } catch (e) {}
                }
                drawer.get_parent()?.remove_child(drawer);
                drawer.destroy();
                drawer = null;
            }
            previewAt.clear();
            if (!on || !grid)
                return;
            const defs = layoutDefs();
            const present = new Set(gridLayout.map((it) => it.id));
            const missing = Object.entries(defs).filter(([id, d]) => d.actor && !present.has(id));
            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'mac-edit-drawer',
                x_align: Clutter.ActorAlign.CENTER,
            });
            /* A space of its own under the panel, like the gallery iOS gives
             * the controls that are not on the grid: a pane with its own tone
             * and its own title, so nothing reads as half-removed. */
            const shelf = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'mac-add-shelf',
                x_align: Clutter.ActorAlign.CENTER,
            });
            /* The pieces are the blocks at their own size, so they are packed
             * the way the grid packs them: a row as wide as the panel, circles
             * waiting side by side, a slider taking a row of its own. */
            if (missing.length) {
                shelf.add_child(new St.Label({
                    text: tr('shelf', 'Disponibili'),
                    style_class: 'mac-edit-drawer-label',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                let row = null;
                let used = 0;
                for (const [id, def] of missing) {
                    const m = previewMetric(previewShape(def));
                    if (!row || used + DRAWER_GAP + m.w > DRAWER_W) {
                        row = new St.BoxLayout({style_class: 'mac-add-row'});
                        shelf.add_child(row);
                        used = 0;
                    }
                    const piece = drawerPiece(id, def);
                    if (piece) {
                        row.add_child(piece);
                        used += (used ? DRAWER_GAP : 0) + m.w;
                    }
                }
                box.add_child(shelf);
            } else {
                box.add_child(new St.Label({
                    text: tr('allBlocks', 'Tutti i blocchi sono nel pannello'),
                    style_class: 'mac-edit-drawer-label',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
            }
            const reset = new St.Button({
                label: tr('reset', 'Ripristina'),
                style_class: 'mac-edit-drawer-item mac-edit-reset',
                can_focus: false,
                x_align: Clutter.ActorAlign.CENTER,
            });
            reset.connect('clicked', () => resetLayout());
            box.add_child(reset);
            drawer = box;
            const panel = grid.get_parent();
            const host = editLabel && editLabel.get_parent() && editLabel.get_parent().get_parent();
            const idx = host && panel ? panel.get_children().indexOf(host) : -1;
            if (panel && idx >= 0)
                panel.insert_child_at_index(box, idx);
            else if (panel)
                panel.add_child(box);
        } catch (e) { fail(e, 'edit drawer'); }
    }

    /* In edit mode a pod is a thing to move, not a button: its buttons and
     * sliders are made non-reactive, so no click can ever reach them — no menu
     * opening, no Wi-Fi toggling under your finger while you drag. The original
     * values are kept and put back when edit mode ends. */
    const mutedInputs = new Map();
    function mutePods(on) {
        const walk = (a) => {
            let kids = [];
            try { kids = a.get_children(); } catch (e) { return; }
            for (const c of kids) {
                // The slider is ui.slider.Slider, not St.Slider: it is found by
                // the style class the stylesheet gives it.
                const isSlider = c.has_style_class_name &&
                    c.has_style_class_name('slider');
                if (c instanceof St.Button || isSlider) {
                    try {
                        if (on) {
                            if (!mutedInputs.has(c))
                                mutedInputs.set(c, {reactive: c.reactive, can_focus: c.can_focus});
                            c.reactive = false;
                            c.can_focus = false;
                        } else if (mutedInputs.has(c)) {
                            const was = mutedInputs.get(c);
                            c.reactive = was.reactive;
                            c.can_focus = was.can_focus;
                            mutedInputs.delete(c);
                        }
                    } catch (e) {}
                }
                walk(c);
            }
        };
        try {
            if (on) {
                for (const p of packGrid())
                    if (p.def.actor)
                        walk(p.def.actor);
            } else {
                for (const [c, was] of mutedInputs) {
                    try {
                        c.reactive = was.reactive;
                        c.can_focus = was.can_focus;
                    } catch (e) {}
                }
                mutedInputs.clear();
            }
        } catch (e) { fail(e, 'mute pods'); }
    }

    /* While the panel is being edited the pointer is watched directly (position
     * and button state, 60 times a second). That is what actually starts and
     * finishes a drag: no synthetic press/motion/release has to travel through
     * the menu's modal grab, which is where the real mouse kept getting lost. */
    let pointerWatchId = 0;
    let pointerWatchFrame = false;   // the pending source is a compositor later
    let pointerWasDown = false;

    /* One sample per DRAWN frame, on the compositor's clock, instead of a 16 ms
     * timer. The timer drifts against the frame clock: it fired twice inside
     * one frame and then skipped one, so a block carried with an even hand
     * still juddered, and the sample could be up to a frame old. This runs
     * right before the panel is drawn, with the newest pointer position there
     * is, so what moves is what you see. */
    function watchTick() {
        pointerWatchId = 0;
        pointerWatchFrame = false;
        // Runs while the editor is open (to catch a press the menu's grab
        // swallows) and while a pod is being pulled.
        if (!editMode && !tug)
            return GLib.SOURCE_REMOVE;
        let ptr = null;
        try {
            ptr = global.get_pointer();
        } catch (e) {
            return GLib.SOURCE_REMOVE;   // no pointer access: event path only
        }
        if (!ptr || ptr.length < 3)
            return GLib.SOURCE_REMOVE;
        const [x, y, mods] = ptr;
        const down = !!(mods & Clutter.ModifierType.BUTTON1_MASK);
        if (editMode && down && !pointerWasDown && !drag && !tug) {
            let target = null;
            try {
                target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE,
                    Math.round(x), Math.round(y));
            } catch (e) {}
            const pod = podUnder(target);
            if (pod)
                startDragAt(pod, x, y);
        }
        if (drag) {
            if (down)
                dragTo(x, y);
            else
                endDrag();
        } else if (tug) {
            if (down)
                tugTo(x, y);
            else
                endTug();
        }
        pointerWasDown = down;
        schedulePointerWatch();
        return GLib.SOURCE_REMOVE;
    }

    function schedulePointerWatch() {
        if (pointerWatchId || (!editMode && !tug))
            return;
        try {
            pointerWatchId = global.compositor.get_laters().add(
                Meta.LaterType.BEFORE_REDRAW, watchTick);
            pointerWatchFrame = true;
        } catch (e) {
            // A shell without laters: the timer is still better than nothing.
            pointerWatchFrame = false;
            try {
                pointerWatchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                    pointerWatchId = 0;
                    return watchTick();
                });
            } catch (e2) { pointerWatchId = 0; }
        }
    }

    function startPointerWatch() {
        if (pointerWatchId)
            return;
        pointerWasDown = false;
        schedulePointerWatch();
    }

    function stopPointerWatch() {
        if (pointerWatchId) {
            try {
                if (pointerWatchFrame)
                    global.compositor.get_laters().remove(pointerWatchId);
                else
                    GLib.source_remove(pointerWatchId);
            } catch (e) {}
            pointerWatchId = 0;
            pointerWatchFrame = false;
        }
        pointerWasDown = false;
    }

    function setEditMode(on) {
        if (!grid || editMode === on)
            return;
        editMode = on;
        try {
            if (editLabel)
                editLabel.text = on ? tr('done', 'Fatto') : editLabelText;
        } catch (e) {}
        if (on) {
            rebuildBadges();
            mutePods(true);
            startPointerWatch();
        } else {
            endTug();
            stopPointerWatch();
            mutePods(false);
            clearBadges();
            // A drag cancelled by leaving edit mode leaves the neighbours at
            // their preview positions: put every block back on its saved cell.
            applyGrid(false);
        }
        buildDrawer(on);
    }

    function findEditButton() {
        const found = [];
        const walk = (a, depth) => {
            if (!a || depth > 6 || found.length)
                return;
            try {
                if (a.visible && a.has_style_class_name && a.has_style_class_name('mac-edit-controls')) {
                    found.push(a);
                    return;
                }
                for (const c of a.get_children())
                    walk(c, depth + 1);
            } catch (e) {}
        };
        try { walk(ext._panel, 0); } catch (e) {}
        return found[0] || null;
    }

    /* The panel's own button launches gnome-control-center from a handler that
     * was connected before this module ever runs, so the press cannot be
     * intercepted in front of it. The button is therefore left in place but
     * hidden, and an identical one takes its slot. */
    function hookEditButton() {
        const btn = findEditButton();
        if (!btn || btn._macEditHooked)
            return;
        btn._macEditHooked = true;
        try {
            let labelText = '';
            for (const c of btn.get_children())
                if (c instanceof St.Label)
                    labelText = c.text;
            const host = btn.get_parent();
            /* `quick-toggle` is what makes Liquid Glass paint a pod behind an
             * actor: the capsule is real frosted glass instead of a CSS
             * imitation of it. The corner radius is handed to the region
             * builder the same way the pods do, and the CSS keeps the small
             * capsule geometry so the theme's toggle padding does not inflate
             * it. */
            const mine = new St.Button({
                style_class: 'mac-edit-controls quick-toggle',
                can_focus: true,
                reactive: true,
                child: new St.Label({text: labelText, style_class: 'mac-edit-label'}),
            });
            mine._macEditHooked = true;
            mine._macPodRadius = 14;
            mine.connect('clicked', () => setEditMode(!editMode));
            if (host) {
                const idx = host.get_children().indexOf(btn);
                host.insert_child_at_index(mine, idx >= 0 ? idx + 1 : -1);
            }
            btn.visible = false;
            editLabel = mine.get_child();
            editLabelText = labelText;
        } catch (e) { fail(e, 'edit button'); }
    }

    /* The opening cascade follows the screen, not the order the tiles were
     * built in: the list is sorted by where every block really sits (top to
     * bottom, then left to right) each time the panel opens, so a slider moved
     * above the rest now arrives first. The shell caches extension.js, so the
     * sort wraps the live _startEntrance instead of editing it. */
    function enterOrder(actors) {
        const defs = layoutDefs();
        const at = new Map();
        for (const [id, def] of Object.entries(defs)) {
            const g = def.actor && geometry.get(id);
            if (g && Number.isFinite(g.x) && Number.isFinite(g.y))
                at.set(def.actor, g);
        }
        const list = (Array.isArray(actors) ? actors : [])
            .map((a, i) => {
                const g = at.get(a);
                // The keys are copied once, so the comparisons below only ever
                // read numbers: two actors with no place in the grid (the Edit
                // button and a pod that was removed) used to compare undefined
                // y's, and the throw killed the whole entrance.
                return g ? {a, i, g, y: g.y, x: g.x}
                    : {a, i, g: null, y: 0, x: 0};
            })
            // No place in the grid: last, in the order they were built.
            .sort((p, q) => {
                if (!p.g || !q.g) {
                    if (!p.g !== !q.g)
                        return p.g ? -1 : 1;
                    return p.i - q.i;
                }
                return (p.y - q.y) || (p.x - q.x) || (p.i - q.i);
            });
        /* A row is not a y: the blocks of one row are centred in it, so a
         * 70px circle sits 1-2px lower than the 73px pill beside it. Grouping
         * by y would make the pill of a row enter before the circles on its
         * left; a half row of tolerance puts them back in their row. */
        const rows = [];
        for (const o of list) {
            const last = rows[rows.length - 1];
            if (o.g && last && last.y !== null && Math.abs(o.y - last.y) <= ROW_H / 2)
                last.items.push(o);
            else
                rows.push({y: o.g ? o.y : null, items: [o]});
        }
        return rows
            .map((r) => r.items.slice().sort((p, q) => (p.x - q.x) || (p.i - q.i)))
            .flat()
            .map((o) => o.a);
    }

    /* The shell keeps ONE extension object and only calls enable()/disable()
     * again, so a "already installed" flag on it stayed true forever and a
     * reload kept the wrapper of an older module. The wrapper is therefore
     * rebuilt from the class method on every enable, and it always calls the
     * enterOrder() of the module that is running now. */
    function installEnterOrder() {
        const proto = ext && ext.constructor && ext.constructor.prototype;
        const orig = proto && proto._startEntrance;
        if (typeof orig !== 'function')
            return;
        ext._startEntrance = function () {
            const saved = this._enterActors;
            let ordered = saved;
            try {
                ordered = enterOrder(saved);
            } catch (e) {
                // The order is a nicety: if it ever fails, the entrance must
                // still run, in the order the tiles were built in.
                fail(e, 'enter order');
            }
            try {
                this._enterActors = ordered;
                return orig.call(this);
            } finally {
                this._enterActors = saved;
            }
        };
    }

    function setupEditor() {
        if (grid)
            return;
        try {
            const panel = ext._panel;
            if (!panel)
                return;
            /* The press of a pod is taken on the stage, not on the pod: in the
             * editor the menu's grab eats it, and outside the editor the pod is
             * a piece of jelly you can pull. One handler, connected once. */
            if (!editStageId)
                editStageId = global.stage.connect('captured-event', onEditPress);
            const defs = layoutDefs();
            const pods = Object.values(defs).map((d) => d.actor).filter((a) => a);
            if (pods.length < Object.keys(defs).length) {
                delay(600).then(setupEditor);
                return;
            }
            grid = new St.Widget({
                layout_manager: new Clutter.FixedLayout(),
                style_class: 'mac-grid',
                width: spanW(GRID_COLS),
                height: 420,
            });
            panel.insert_child_at_index(grid, 0);
            for (const a of pods) {
                const par = a.get_parent();
                if (par)
                    par.remove_child(a);
                grid.add_child(a);
            }
            /* The rows and columns that used to hold the pods are empty now.
             * They are taken out of the panel instead of hidden: the detail
             * sheet remembers the panel's children and restores them, and an
             * empty row would come back as a 12px gap. */
            const keep = new Set([grid]);
            /* The detail sheet is one of the panel's children too (buildRoot
             * adds it at start-up). Removing it here detached the Wi-Fi /
             * Bluetooth panel from the stage: pressing a pill hid the grid and
             * left an empty box, i.e. the Control Center "went invisible". */
            if (detailRoot)
                keep.add(detailRoot);
            const btn = findEditButton();
            if (btn && btn.get_parent())
                keep.add(btn.get_parent());
            for (const kid of [...panel.get_children()]) {
                if (keep.has(kid))
                    continue;
                panel.remove_child(kid);
                droppedRows.push(kid);
            }
            gridLayout = readLayout();
            applyGrid(false);
            installEnterOrder();
            hookEditButton();
            const s = layoutStore();
            if (s) {
                const id = s.connect('changed::layout', () => {
                    const parsed = readLayout();
                    if (JSON.stringify(parsed) === JSON.stringify(gridLayout))
                        return;
                    gridLayout = parsed;
                    applyGrid(true);
                });
                panel.connect('destroy', () => {
                    try { s.disconnect(id); } catch (e) {}
                });
            }
        } catch (e) { fail(e, 'editor setup'); }
    }

    // A state may also change from outside (GNOME Settings, another toggle):
    // snap the icons to it when the panel opens, then settle for wifi.
    let menuId = 0;
    try {
        menuId = ext._qs.menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                stopTilePoll();
                setEditMode(false);
                return;
            }
            muteThemePrompt();
            loadStile();
            applyGrafica();
            readAccentHex();
            applyAccent();
            scrubTextColors();
            syncArt();
            alignCircleRows();
            applyGrid(false);
            // Liquid Glass samples and re-writes the text colours while the menu
            // opens (and again on each re-sample), so sweep a few times instead
            // of trusting the single pass above.
            for (const ms of [40, 120, 260, 520, 900])
                delay(ms).then(() => scrubTextColors());
            for (const k of ['wifi', 'bt', 'sun', 'moon', 'dark'])
                syncTile(k, false);
            settle('wifi');
            startTilePoll();
        });
    } catch (e) {}

    // Pressing the top-bar CC button while a detail is open: go back to the CC
    // (instant, no animation) and keep the menu open. The event is stopped so
    // the button does not close the menu; a second press, now on the CC, closes
    // it normally.
    try {
        detailClickId = global.stage.connect('captured-event', (_s, ev) => {
            if (ev.type() !== Clutter.EventType.BUTTON_PRESS && ev.type() !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            if (!detailRoot || !detailRoot.visible || !currentKind)
                return Clutter.EVENT_PROPAGATE;
            const menu = ext._qs?.menu;
            if (!menu || !menu.isOpen)
                return Clutter.EVENT_PROPAGATE;
            let my = 0;
            try { my = ev.get_coords()[1]; } catch (e) { return Clutter.EVENT_PROPAGATE; }
            let ph = 40;
            try { ph = Main.panel.height || 40; } catch (e) {}
            if (my > ph + 4)
                return Clutter.EVENT_PROPAGATE;
            backInstant();
            return Clutter.EVENT_STOP;
        });
    } catch (e) {}

    /* BlueZ is reached over the SYSTEM bus. Its adapter object is discovered
     * lazily (and cached) so both the Powered switch and the device list agree
     * on the same path. */
    let btAdapter = null;
    function findBtAdapter() {
        if (btAdapter) return Promise.resolve(btAdapter);
        return dbusCall(Gio.DBus.system, 'org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects')
            .then((res) => {
                const objs = res?.deepUnpack()[0] || {};
                for (const p of Object.keys(objs)) {
                    if (objs[p] && objs[p]['org.bluez.Adapter1']) { btAdapter = p; break; }
                }
                return btAdapter;
            }).catch(() => null);
    }
    // Ask the adapter to look for nearby devices. Without this BlueZ only
    // reports already-known (paired) devices, so the panel looked empty.
    function startBtDiscovery() {
        findBtAdapter().then((p) => {
            if (p) return dbusCall(Gio.DBus.system, 'org.bluez', p, 'org.bluez.Adapter1', 'StartDiscovery');
        }).catch(() => {});
    }
    function stopBtDiscovery() {
        if (btAdapter)
            dbusCall(Gio.DBus.system, 'org.bluez', btAdapter, 'org.bluez.Adapter1', 'StopDiscovery').catch(() => {});
    }

    // The detail sheet is built as a CHILD of the main panel (`.mac-cc`), exactly
    // like the tiles. That nesting matters: Liquid Glass paints one frosted glass
    // region per element carrying the `quick-toggle` class, and it is happy with
    // pods nested inside the panel — the tiles themselves are pods there — but a
    // pod added as a DIRECT child of `menu.box` breaks its per-frame layout pass
    // (`set_child_below_sibling` assertions spam forever and all the glass dies).
    // We also build it before the menu is ever opened so it exists from the start.
    function buildRoot() {
        if (detailRoot) return detailRoot;
        const host = ext._panel;
        if (!host) return null;
        detailRoot = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-cc-detail',
            visible: false, opacity: 0, x_expand: true,
            /* Nothing of the popup may paint outside its own box while it
             * grows out of the pressed block (or shrinks back). */
            clip_to_allocation: true,
        });
        detailRoot._macPodRadius = popupPodRadius;
        // Tag as a Liquid Glass pod, same as the tiles (see asGlassToggle).
        try { h.asGlassToggle && h.asGlassToggle(detailRoot); } catch (e) {}
        host.add_child(detailRoot);
        detailCont = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'mac-cc-detail-cont',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        detailRoot.add_child(detailCont);
        refreshMainKids();
        return detailRoot;
    }
    /* The list of the panel's children cannot be cached: the editor replaces the
     * old rows with the free grid, so the cached copy hid eight detached rows
     * while the grid (and every pod in it) stayed visible on top of the sheet.
     * That is why the Wi-Fi/Bluetooth panels seemed not to open at all. It is
     * read again at every show/hide, where it is actually used. */
    function refreshMainKids() {
        const host = ext._panel;
        mainKids = host
            ? host.get_children().filter((c) => c !== detailRoot)
            : null;
        return mainKids;
    }
    function ensureRoot() { return detailRoot || buildRoot(); }

    // COEXISTENCE GUARD with the Liquid Glass extension. Its glass is drawn by a
    // private host actor (a LayoutOpaqueActor named 'liquid-glass-toggle-host')
    // that it keeps pinned inside `menu.box`. Our extension empties that box on
    // enable to hide the stock Quick Settings, and if it manages to remove this
    // host too, Liquid Glass then spams `set_child_below_sibling` assertion
    // failures every frame and ALL the glass disappears. extension.js now skips
    // that host (permanent fix), but extension.js is cached by the shell and only
    // reloads on login, so here — in the hot-reloadable module — we put it back
    // if we find it sitting in `ext._removed`. Detecting it by its GType name
    // avoids relying on the actor name, which St-18 does not expose as `.name`.
    function restoreGlassHost() {
        try {
            const box = ext._qs && ext._qs.menu && ext._qs.menu.box;
            const rem = ext._removed;
            if (!box || !Array.isArray(rem))
                return;
            for (let k = 0; k < rem.length; k++) {
                const child = rem[k] && rem[k][0];
                if (!child)
                    continue;
                let cn = '';
                try { cn = (child.constructor && child.constructor.name) || ''; } catch (e) {}
                let nm = '';
                try { nm = (child.get_name && child.get_name()) || ''; } catch (e) {}
                if (cn === 'LayoutOpaqueActor' || nm === 'liquid-glass-toggle-host') {
                    try { box.add_child(child); } catch (e) { try { box.insert_child_at_index(child, 0); } catch (e2) {} }
                    rem.splice(k, 1);
                    warn('coexistence guard: put the Liquid Glass host back into menu.box');
                    return;
                }
            }
        } catch (e) { warn('restoreGlassHost: ' + e); }
    }

    // Build it right after the extension finishes enabling (idle), while the
    // menu is still closed.
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        try { buildRoot(); } catch (e) { fail(e, 'buildRoot'); }
        restoreGlassHost();
        return GLib.SOURCE_REMOVE;
    });

    

    function clear() {
        while (detailCont && detailCont.get_n_children() > 0) {
            const c = detailCont.get_last_child();
            if (!c) break;
            detailCont.remove_child(c);
            try { c.destroy(); } catch (e) {}
        }
    }

    function sep() { return new St.Widget({style_class: 'mac-panel-sep', height: 1, x_expand: true}); }
    function section(t) { return new St.Label({text: String(t), style_class: 'mac-panel-section', x_expand: true}); }

    function headerRow(title, sw) {
        const r = new St.BoxLayout({style_class: 'mac-panel-header', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const lab = new St.Label({text: String(title), style_class: 'mac-panel-title', x_expand: true});
        try { lab.clutter_text.ellipsize = Pango.EllipsizeMode.END; } catch (e) {}
        r.add_child(lab);
        if (sw) r.add_child(sw);
        return r;
    }
    function subtitleRow(text) {
        const l = new St.Label({text: String(text ?? ''), style_class: 'mac-panel-subtitle', x_expand: true});
        try { l.clutter_text.ellipsize = Pango.EllipsizeMode.END; } catch (e) {}
        return l;
    }

    function infoRow(text) {
        const l = new St.Label({text: String(text), style_class: 'mac-panel-info', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER});
        try { l.clutter_text.ellipsize = Pango.EllipsizeMode.END; l.clutter_text.set_alignment(Pango.Alignment.CENTER, 0.5); } catch (e) {}
        return l;
    }

    // A text-only row that launches a Settings page and closes the menu, as in
    // the macOS 26 popups ("Wi-Fi Settings…", "Bluetooth Settings…", ...).
    function linkRow(label, cmd) {
        const lab = new St.Label({text: String(label), style_class: 'mac-panel-link-label', x_expand: true, reactive: false});
        try { lab.clutter_text.ellipsize = Pango.EllipsizeMode.END; } catch (e) {}
        const b = new St.Button({style_class: 'mac-panel-item mac-panel-link', x_expand: true,
            child: lab, can_focus: true, reactive: true});
        b.connect('clicked', () => {
            if (cmd) launch(cmd);
            try { ext._qs.menu.close(); } catch (e) {}
        });
        return b;
    }

    function readIntFile(path) {
        try {
            const [, bytes] = GLib.file_get_contents(path);
            const n = parseInt(new TextDecoder().decode(bytes).trim(), 10);
            return Number.isFinite(n) ? n : null;
        } catch (e) { return null; }
    }
    function backlightDev() {
        try {
            const it = Gio.File.new_for_path('/sys/class/backlight')
                .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = it.next_file(null))) {
                const n = info.get_name();
                if (n && readIntFile(`/sys/class/backlight/${n}/max_brightness`) !== null)
                    return n;
            }
        } catch (e) {}
        return null;
    }
    function readBrightness() {
        const dev = backlightDev();
        if (!dev) return null;
        const max = readIntFile(`/sys/class/backlight/${dev}/max_brightness`);
        const cur = readIntFile(`/sys/class/backlight/${dev}/brightness`);
        if (max > 0 && cur !== null)
            return Math.max(0, Math.min(1, cur / max));
        return null;
    }
    function writeBrightness(v) {
        try {
            if (ext._display?.slider && Math.abs((ext._display.slider.value || 0) - v) > 0.005) {
                ext._display.slider.value = v;
                return;
            }
        } catch (e) {}
        const dev = backlightDev();
        if (!dev) return;
        const max = readIntFile(`/sys/class/backlight/${dev}/max_brightness`) || 100;
        const val = Math.round(Math.max(0.01, Math.min(1, v)) * max);
        dbusCall(Gio.DBus.system, 'org.freedesktop.login1', '/org/freedesktop/login1/session/auto',
            'org.freedesktop.login1.Session', 'SetBrightness',
            new GLib.Variant('(ssu)', ['backlight', dev, val])).catch(() => {});
    }
    function getMixer() {
        try { ext._mixer ??= Volume.getMixerControl(); return ext._mixer; } catch (e) { return null; }
    }
    function writeVolume(v) {
        try {
            const m = getMixer();
            const sink = m?.get_default_sink?.();
            if (sink) {
                sink.volume = Math.max(0, Math.min(1, v)) * m.get_vol_max_norm();
                sink.push_volume();
            }
        } catch (e) {}
        try {
            if (ext._sound?.slider && Math.abs((ext._sound.slider.value || 0) - v) > 0.001)
                ext._sound.slider.value = v;
        } catch (e) {}
    }

    // Slider row of the display/sound popups: small glyph, jelly slider, glyph.
    function detailSliderRow({low, high, value, onValue}) {
        const slider = new Slider(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0)));
        slider.x_expand = true;
        slider.y_align = Clutter.ActorAlign.CENTER;
        const lowIc = new St.Icon({gicon: h.symbol(low), style_class: 'mac-panel-slider-icon', reactive: false});
        const highIc = new St.Icon({gicon: h.symbol(high), style_class: 'mac-panel-slider-icon', reactive: false});
        const row = new St.BoxLayout({style_class: 'mac-panel-slider-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        row.add_child(lowIc);
        row.add_child(slider);
        row.add_child(highIc);
        let quiet = true;
        slider.connect('notify::value', () => {
            if (quiet) return;
            try { onValue && onValue(slider.value); } catch (e) {}
        });
        if (graficaMac)
            installJellyKnob(slider, {width: 24, height: 16, height0: 22, glassW: 30, glassH: 26, owner: row});
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { quiet = false; return GLib.SOURCE_REMOVE; });
        return {row, slider};
    }

    // Round toggle with caption below, like Dark Mode / Night Shift in the
    // Display popup of macOS 26.
    function roundChoice({kind, label, on, onToggle}) {
        const glyph = makeGlyph(kind, 20, h, 'mac-panel-icon');
        glyph.set(!!on, false);
        const btn = new St.Button({
            toggle_mode: true, checked: !!on,
            style_class: 'mac-panel-round', reactive: true, can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            child: glyph.actor,
        });
        const sub = new St.Label({text: on ? tr('onF', 'On') : tr('offF', 'Off'), style_class: 'mac-panel-round-sub', x_align: Clutter.ActorAlign.CENTER});
        const syncPseudo = (v) => {
            try {
                if (v) btn.add_style_pseudo_class('checked');
                else btn.remove_style_pseudo_class('checked');
            } catch (e) {}
        };
        syncPseudo(!!on);
        btn.connect('notify::checked', () => {
            const v = !!btn.checked;
            syncPseudo(v);
            sub.text = v ? tr('onF', 'On') : tr('offF', 'Off');
            glyph.set(v, true);
            try { onToggle && onToggle(v); } catch (e) {}
        });
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-panel-round-item', x_expand: true});
        col.add_child(btn);
        col.add_child(new St.Label({text: label, style_class: 'mac-panel-round-label', x_align: Clutter.ActorAlign.CENTER}));
        col.add_child(sub);
        return col;
    }

    function skeletonWifi() {
        let quiet = true;
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, name: 'wifi-list'});
        const sub = subtitleRow(tr('wifi', 'Wi-Fi'));
        const refreshList = () => {
            if (currentKind !== 'wifi' || !detailRoot || !detailRoot.visible) return;
            populateWifi(list, gen, false, sub).catch(() => {});
        };
        const sw = mkJellySwitch(true, (on) => {
            if (quiet) return;
            dbusCall(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
                'org.freedesktop.DBus.Properties', 'Set',
                new GLib.Variant('(ssv)', ['org.freedesktop.NetworkManager', 'WirelessEnabled',
                    new GLib.Variant('b', on)]))
                .then(() => { refreshList(); syncMainTiles(); })
                .catch(e => warn(`WirelessEnabled set failed: ${e}`));
        });
        // Mirror the real radio state (the switch starts ON only until this lands;
        // the quiet flag keeps that first sync from firing a Set back at NM).
        propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager', 'WirelessEnabled')
            .then((on) => { sw.checked = !!on; }).catch(() => {}).then(() => { quiet = false; });
        detailCont.add_child(headerRow('Wi-Fi', sw));
        // The line under the title shows the active network, like the
        // reference; pressing it unfolds the network list.
        const subBtn = new St.Button({style_class: 'mac-panel-item mac-panel-subrow', x_expand: true,
            child: sub, can_focus: false, reactive: true});
        detailCont.add_child(subBtn);
        detailCont.add_child(sep());
        detailCont.add_child(linkRow(tr('networkSettings', 'Network Settings…'), 'gnome-control-center network'));
        detailCont.add_child(linkRow(tr('wifiSettings', 'Wi-Fi Settings…'), 'gnome-control-center wifi'));
        const listWrap = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        listWrap.add_child(sep());
        listWrap.add_child(section(tr('networks', 'Networks')));
        listWrap.add_child(scrollList(list));
        listWrap.visible = false;
        subBtn.connect('clicked', () => {
            listWrap.visible = !listWrap.visible;
            if (listWrap.visible)
                populateWifi(list, gen, true, sub).catch(() => {});
        });
        detailCont.add_child(listWrap);
        return {list, sub};
    }

    function skeletonBluetooth() {
        // BlueZ lives on the SYSTEM bus (not the session bus) and its state is
        // a property of the Adapter1 object, so resolve the adapter path first.
        let quiet = true;
        const sw = mkJellySwitch(true, (on) => {
            if (quiet) return;
            findBtAdapter().then((p) => {
                if (!p) return null;
                return dbusCall(Gio.DBus.system, 'org.bluez', p, 'org.freedesktop.DBus.Properties', 'Set',
                    new GLib.Variant('(ssv)', ['org.bluez.Adapter1', 'Powered', new GLib.Variant('b', on)]));
            }).then(() => {
                syncMainTiles();
                if (on)
                    startBtDiscovery();
                else
                    stopBtDiscovery();
            }).catch(e => warn(`BlueZ Powered set failed: ${e && (e.message || e)}`));
        });
        findBtAdapter().then((p) => {
            if (!p) return null;
            return propGet(Gio.DBus.system, 'org.bluez', p, 'org.bluez.Adapter1', 'Powered');
        }).then((on) => {
            if (on !== null && on !== undefined) sw.checked = !!on;
        }).catch(() => {}).then(() => { quiet = false; });
        detailCont.add_child(headerRow('Bluetooth', sw));
        detailCont.add_child(sep());
        detailCont.add_child(linkRow(tr('bluetoothSettings', 'Bluetooth Settings…'), 'gnome-control-center bluetooth'));
        return null;
    }

    function skeletonDisplay() {
        const nightOn = !!(ext._colorSettings && ext._colorSettings.get_boolean('night-light-enabled'));
        const darkOn = !!(ext._ifaceSettings && ext._ifaceSettings.get_string('color-scheme') === 'prefer-dark');
        detailCont.add_child(headerRow(tr('display', 'Display'), null));
        const b0 = readBrightness();
        const init = b0 ?? (Number.isFinite(ext._display?.slider?.value) ? ext._display.slider.value : 0.5);
        const br = detailSliderRow({
            low: 'sun-min', high: 'sun-max', value: init,
            onValue: (v) => writeBrightness(v),
        });
        detailCont.add_child(br.row);
        const pair = new St.BoxLayout({style_class: 'mac-panel-round-row', x_expand: true});
        pair.add_child(roundChoice({
            kind: 'contrast', label: tr('darkMode', 'Dark Mode'), on: darkOn,
            onToggle: (on) => {
                try { ext._ifaceSettings && ext._ifaceSettings.set_string('color-scheme', on ? 'prefer-dark' : 'default'); } catch (e) {}
                syncTile('dark', true, on);
                syncMainTiles();
            },
        }));
        pair.add_child(roundChoice({
            kind: 'sun', label: tr('night', 'Night Shift'), on: nightOn,
            onToggle: (on) => {
                try { ext._colorSettings && ext._colorSettings.set_boolean('night-light-enabled', on); } catch (e) {}
                syncTile('sun', true, on);
                syncMainTiles();
            },
        }));
        detailCont.add_child(pair);
        detailCont.add_child(sep());
        detailCont.add_child(linkRow(tr('displaySettings', 'Display Settings…'), 'gnome-control-center display'));
    }

    function skeletonSound() {
        detailCont.add_child(headerRow(tr('sound', 'Sound'), null));
        detailCont.add_child(sep());
        let v0 = 0.5;
        try {
            const m = getMixer();
            const sink = m?.get_default_sink?.();
            if (sink)
                v0 = Math.max(0, Math.min(1, sink.volume / m.get_vol_max_norm()));
            else if (Number.isFinite(ext._sound?.slider?.value))
                v0 = ext._sound.slider.value;
        } catch (e) {}
        const vol = detailSliderRow({
            low: 'speaker-low', high: 'speaker-high', value: v0,
            onValue: (v) => writeVolume(v),
        });
        detailCont.add_child(vol.row);
        detailCont.add_child(sep());
        detailCont.add_child(linkRow(tr('soundSettings', 'Sound Settings…'), 'gnome-control-center sound'));
    }

    function skeletonFocus() {
        const dndOn = !!(ext._notifSettings && !ext._notifSettings.get_boolean('show-banners'));
        const moong = makeGlyph('moon', 18, h, 'mac-panel-icon');
        moong.set(dndOn, false);
        const row = new St.BoxLayout({style_class: 'mac-panel-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const chip = new St.Bin({style_class: 'mac-panel-chip mac-chip-round mac-chip-purple',
            child: moong.actor, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        row.add_child(chip);
        row.add_child(new St.Label({text: tr('dndShort', 'Do Not Disturb'), style_class: 'mac-panel-label', x_expand: true}));
        const b = new St.Button({style_class: 'mac-panel-item', x_expand: true, child: row});
        b.connect('clicked', () => {
            const on = !!(ext._notifSettings && !ext._notifSettings.get_boolean('show-banners'));
            const next = !on;
            try { ext._notifSettings && ext._notifSettings.set_boolean('show-banners', !next); } catch (e) {}
            moong.set(next, true);
            syncTile('moon', true, next);
            syncMainTiles();
        });
        detailCont.add_child(headerRow(tr('focus', 'Focus'), null));
        detailCont.add_child(sep());
        detailCont.add_child(b);
        detailCont.add_child(sep());
        detailCont.add_child(linkRow(tr('focusSettings', 'Focus Settings…'), 'gnome-control-center notifications'));
    }

    /* ---------- PulsarOS graphics: the original detail panels ----------
     * Kept exactly as they were, so the PulsarOS style is not changed by the
     * Mac presets. Used while graficaMac is false. */
    function pulsarBackRow() {
        const b = new St.Button({style_class: 'mac-panel-back mac-panel-item', x_expand: true,
            child: mkRow('go-previous-symbolic', tr('back', 'Back'))});
        b.connect('clicked', () => back());
        return b;
    }
    function pulsarHeaderRow(title, sw) {
        const r = new St.BoxLayout({style_class: 'mac-panel-header', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const lab = new St.Label({text: String(title), style_class: 'mac-panel-title', x_expand: true});
        try { lab.clutter_text.ellipsize = Pango.EllipsizeMode.END; } catch (e) {}
        r.add_child(lab);
        if (sw) r.add_child(sw);
        return r;
    }
    function pulsarSettingsRow(cmd, label, chipClass) {
        const b = new St.Button({style_class: 'mac-panel-item', x_expand: true,
            child: mkRow('emblem-system-symbolic', label, null, chipClass || 'mac-chip-gray')});
        b.connect('clicked', () => { launch(cmd); try { ext._qs.menu.close(); } catch (e) {} });
        return b;
    }
    function pulsarSwitchRow(iconName, chipClass, label, sw, glyph) {
        return mkRow(iconName, label, sw, chipClass, glyph);
    }
    function pulsarSkeletonSimple(title, extra) {
        detailCont.add_child(sep());
        detailCont.add_child(pulsarHeaderRow(title, null));
        detailCont.add_child(sep());
        if (extra) extra();
    }
    function pulsarSkeletonWifi() {
        let quiet = true;
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, name: 'wifi-list'});
        const refreshList = () => {
            if (currentKind !== 'wifi' || !detailRoot || !detailRoot.visible) return;
            populateWifi(list, gen, false).catch(() => {});
        };
        const sw = mkSwitch(true, (on) => {
            if (quiet) return;
            dbusCall(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
                'org.freedesktop.DBus.Properties', 'Set',
                new GLib.Variant('(ssv)', ['org.freedesktop.NetworkManager', 'WirelessEnabled',
                    new GLib.Variant('b', on)]))
                .then(() => { refreshList(); syncMainTiles(); })
                .catch(e => warn(`WirelessEnabled set failed: ${e}`));
        });
        propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager', 'WirelessEnabled')
            .then((on) => { sw.checked = !!on; }).catch(() => {}).then(() => { quiet = false; });
        detailCont.add_child(pulsarHeaderRow('Wi-Fi', sw));
        detailCont.add_child(section(tr('networks', 'Networks')));
        detailCont.add_child(scrollList(list));
        detailCont.add_child(sep());
        detailCont.add_child(pulsarSettingsRow('gnome-control-center wifi', tr('wifiSettings', 'Wi-Fi Settings…'), 'mac-chip-blue'));
        return list;
    }
    function pulsarSkeletonBluetooth() {
        let quiet = true;
        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, name: 'bt-list'});
        const refreshList = () => {
            if (currentKind !== 'bluetooth' || !detailRoot || !detailRoot.visible) return;
            populateBluetooth(list, gen, false).catch(() => {});
        };
        const sw = mkSwitch(true, (on) => {
            if (quiet) return;
            findBtAdapter().then((p) => {
                if (!p) return null;
                return dbusCall(Gio.DBus.system, 'org.bluez', p, 'org.freedesktop.DBus.Properties', 'Set',
                    new GLib.Variant('(ssv)', ['org.bluez.Adapter1', 'Powered', new GLib.Variant('b', on)]));
            }).then(() => {
                syncMainTiles();
                if (on) {
                    startBtDiscovery();
                    [1500, 3500, 7000].forEach(t =>
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, t, () => { refreshList(); return GLib.SOURCE_REMOVE; }));
                } else {
                    stopBtDiscovery();
                    refreshList();
                }
            }).catch(e => warn(`BlueZ Powered set failed: ${e && (e.message || e)}`));
        });
        findBtAdapter().then((p) => {
            if (!p) return null;
            return propGet(Gio.DBus.system, 'org.bluez', p, 'org.bluez.Adapter1', 'Powered');
        }).then((on) => {
            if (on !== null && on !== undefined) sw.checked = !!on;
        }).catch(() => {}).then(() => { quiet = false; });
        detailCont.add_child(pulsarHeaderRow('Bluetooth', sw));
        detailCont.add_child(section(tr('devices', 'Devices')));
        detailCont.add_child(scrollList(list));
        detailCont.add_child(sep());
        detailCont.add_child(pulsarSettingsRow('gnome-control-center bluetooth', tr('bluetoothSettings', 'Bluetooth Settings…'), 'mac-chip-blue'));
        return list;
    }

    async function populateWifi(list, myGen, animate, sub = null) {
        const NM = 'org.freedesktop.NetworkManager';
        try {
            const devs = await dbusCall(Gio.DBus.system, NM, '/org/freedesktop/NetworkManager', NM, 'GetDevices');
            const paths = devs?.deepUnpack()[0] || [];
            let wifiDev = null;
            for (const p of paths) {
                try {
                    const d = (await dbusCall(Gio.DBus.system, NM, p, 'org.freedesktop.DBus.Properties', 'GetAll',
                        new GLib.Variant('(s)', ['org.freedesktop.NetworkManager.Device'])))?.deepUnpack()[0] || {};
                    if (pget(d, 'DeviceType') === 2) { wifiDev = p; break; }
                } catch (e) {}
            }
            if (gen !== myGen) return;
            if (!wifiDev) {
                if (sub) sub.text = tr('off', 'Off');
                clearChildren(list); list.add_child(infoRow(tr('noWifiDev', 'No Wi-Fi device found.'))); return;
            }
            const w = (await dbusCall(Gio.DBus.system, NM, wifiDev, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', ['org.freedesktop.NetworkManager.Device.Wireless'])))?.deepUnpack()[0] || {};
            const aps = pget(w, 'AccessPoints', []) || [];
            const active = pget(w, 'ActiveAccessPoint', '/');
            const rows = [];
            for (const ap of aps) {
                try {
                    const a = (await dbusCall(Gio.DBus.system, NM, ap, 'org.freedesktop.DBus.Properties', 'GetAll',
                        new GLib.Variant('(s)', ['org.freedesktop.NetworkManager.AccessPoint'])))?.deepUnpack()[0] || {};
                    rows.push({path: ap, ssid: decodeSs(pget(a, 'Ssid', '')) || '?', strength: pget(a, 'Strength', 0)});
                } catch (e) {}
            }
            rows.sort((x, y) => (y.strength - x.strength) || x.ssid.localeCompare(y.ssid));
            if (gen !== myGen) return;
            if (sub) {
                let activeSsid = null;
                for (const r of rows) {
                    if (r.path === active) { activeSsid = r.ssid; break; }
                }
                const base = tr('wifi', 'Wi-Fi');
                sub.text = activeSsid ? `${base}: ${activeSsid}`
                    : (rows.length ? tr('notConnected', 'Not connected') : tr('off', 'Off'));
            }
            if (!rows.length) { clearChildren(list); list.add_child(infoRow(tr('noNetworks', 'No networks found.'))); return; }
            // Clear right before repopulating (synchronously) so a refresh never
            // leaves the list momentarily empty/flickering.
            clearChildren(list);
            let ri = 0;   // position in the list, for the arrival stagger
            for (const r of rows) {
                const isActive = r.path === active;
                const sigIcon = r.strength > 70 ? 'network-wireless-signal-good-symbolic'
                    : r.strength > 40 ? 'network-wireless-signal-medium-symbolic'
                    : 'network-wireless-signal-weak-symbolic';
                const row = mkRow(sigIcon, r.ssid, isActive ? tr('connected', 'Connected') : null, 'mac-chip-blue');
                const b = new St.Button({style_class: 'mac-panel-item', x_expand: true, child: row});
                b.connect('clicked', () => {
                    dbusCall(Gio.DBus.system, NM, '/org/freedesktop/NetworkManager', NM, 'ActivateConnection',
                        new GLib.Variant('(ooo)', ['/', wifiDev, r.path]))
                        .then(syncMainTiles)
                        .catch(e => warn(`Wi-Fi activation failed: ${e && (e.message || e)}`));
                    back();
                });
                addRowStaggered(list, b, ri++, myGen, animate);
            }
        } catch (e) {
            if (gen !== myGen) return;
            warn(`populate Wi-Fi failed (NetworkManager absent?): ${e && (e.message || e)}`);
            clearChildren(list);
            list.add_child(infoRow(tr('noNM', 'NetworkManager not available.')));
        }
    }

    async function populateBluetooth(list, myGen, animate) {
        try {
            const res = await dbusCall(Gio.DBus.system, 'org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects');
            const objs = res?.deepUnpack()[0] || {};
            if (gen !== myGen) return;
            const devices = [];
            for (const path of Object.keys(objs)) {
                const d = objs[path];
                if (d && d['org.bluez.Device1']) {
                    const p = d['org.bluez.Device1'];
                    devices.push({
                        path,
                        name: pget(p, 'Alias', null) || pget(p, 'Name', null) || path.split('/').pop(),
                        connected: !!pget(p, 'Connected', false),
                        paired: !!pget(p, 'Paired', false),
                        icon: pget(p, 'Icon', 'bluetooth-symbolic'),
                    });
                }
            }
            // Paired/connected devices first, then the rest by name.
            devices.sort((x, y) => (y.connected - x.connected) || (y.paired - x.paired) || x.name.localeCompare(y.name));
            if (gen !== myGen) return;
            if (!devices.length) { clearChildren(list); list.add_child(infoRow(tr('noBt', 'No Bluetooth devices.'))); return; }
            // Clear right before repopulating (synchronously) to avoid a flash of
            // an empty list while a refresh is in flight.
            clearChildren(list);
            let ri = 0;   // position in the list, for the arrival stagger
            for (const dev of devices) {
                const right = new St.Label({
                    text: dev.connected ? tr('connected', 'Connected') : (dev.paired ? tr('paired', 'Paired') : ''),
                    style_class: 'mac-panel-sub',
                });
                const row = mkRow(dev.icon, dev.name, right, 'mac-chip-blue');
                const b = new St.Button({style_class: 'mac-panel-item', x_expand: true, child: row});
                b.connect('clicked', () => {
                    dbusCall(Gio.DBus.system, 'org.bluez', dev.path, 'org.bluez.Device1',
                        dev.connected ? 'Disconnect' : 'Connect', null)
                        .then(() => {
                            syncMainTiles();
                            // Reflect the new "Connected/Paired" state in the list.
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                                if (gen === myGen) populateBluetooth(list, myGen, false).catch(() => {});
                                return GLib.SOURCE_REMOVE;
                            });
                        })
                        .catch(e => warn(`Bluetooth ${dev.connected ? 'disconnect' : 'connect'} failed: ${e && (e.message || e)}`));
                });
                addRowStaggered(list, b, ri++, myGen, animate);
            }
        } catch (e) {
            if (gen !== myGen) return;
            warn(`populate Bluetooth failed (BlueZ absent?): ${e && (e.message || e)}`);
            clearChildren(list);
            list.add_child(infoRow(tr('noBlueZ', 'BlueZ not available.')));
        }
    }

    function clearChildren(box) {
        if (!box) return;
        while (box.get_n_children() > 0) {
            const c = box.get_last_child();
            if (!c) break;
            box.remove_child(c);
            try { c.destroy(); } catch (e) {}
        }
    }

    // Wi-Fi can list a dozen networks and Bluetooth a house full of devices. The
    // list used to be built entire at the end of the reveal, which made the sheet
    // jump ~250px in a single frame and every row appear at once — "it snaps open
    // and the whole list is just there". Rows now arrive one after another and
    // fade in, so the sheet grows with them and the list reads as filling in.
    // Refresh passes animate=false: re-staggering the list every few seconds while
    // the adapter rescans would only make it blink.
    const ROW_STEP = 35;      // ms between one row and the next
    const ROW_MAX_WAIT = 420; // cap, so a very long list does not crawl for seconds
    function addRowStaggered(list, row, i, myGen, animate) {
        const put = () => {
            if (gen !== myGen) return;
            try {
                if (animate) {
                    row.opacity = 0;
                    row.translation_y = 6;
                }
                list.add_child(row);
                if (animate)
                    row.ease({opacity: 255, translation_y: 0, duration: 200, mode: EASE});
            } catch (e) { warn(`row add failed: ${e && (e.message || e)}`); }
        };
        if (!animate) { put(); return; }
        const d = Math.min(i * ROW_STEP, ROW_MAX_WAIT);
        if (d <= 0) { put(); return; }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, d, () => { put(); return GLib.SOURCE_REMOVE; });
    }

    // Wi-Fi can find a dozen networks and Bluetooth a house full of devices: put
    // the rows in a scroll view capped at a sensible height so the sheet keeps a
    // normal size and the extra entries scroll, exactly like macOS does.
    function scrollList(list) {
        return new St.ScrollView({
            style_class: 'mac-panel-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            child: list,
        });
    }

    /* Where the detail sheet grows from and how big it starts. The sheet keeps
     * the centre of the pill that opened it as its pivot, and begins at the
     * pill's own scale (anchor size / sheet size) so it appears to pour out of
     * that icon and stretch into the full panel — the macOS reveal — instead of
     * scaling up in place from its middle. */
    function anchorTransform() {
        let px = 0.5, py = 0.0, sx = 0.9, sy = 0.85;
        try {
            const a = anchor;
            if (!a || !detailRoot)
                return {px, py, sx, sy};
            const [ax, ay] = a.get_transformed_position();
            const [aw, ah] = a.get_transformed_size();
            let [rx, ry] = detailRoot.get_transformed_position();
            let [rw, rh] = detailRoot.get_transformed_size();
            if (!(rw > 0) || !(rh > 0)) {
                // First open: the sheet has no allocation of its own yet, so
                // derive its box from the host panel minus the panel padding
                // (the sheet is the panel's only visible child).
                const host = ext._panel;
                if (host) {
                    const [hx, hy] = host.get_transformed_position();
                    const [hw, hh] = host.get_transformed_size();
                    let padL = 22, padT = 22;
                    try {
                        const tn = host.get_theme_node();
                        if (tn) { padL = tn.get_padding(St.Side.LEFT); padT = tn.get_padding(St.Side.TOP); }
                    } catch (e) {}
                    rx = hx + padL; ry = hy + padT;
                    rw = hw - padL * 2; rh = hh - padT * 2;
                }
            }
            if (rw > 0 && rh > 0) {
                px = Math.max(0, Math.min(1, (ax + aw / 2 - rx) / rw));
                py = Math.max(0, Math.min(1, (ay + ah / 2 - ry) / rh));
                sx = Math.max(0.10, Math.min(1, aw / rw));
                sy = Math.max(0.10, Math.min(1, ah / rh));
            }
        } catch (e) {}
        return {px, py, sx, sy};
    }

    function anchorBox() {
        try {
            const a = anchor;
            if (!a) return null;
            const [ax, ay] = a.get_transformed_position();
            const [aw, ah] = a.get_transformed_size();
            if (aw > 2 && ah > 2)
                return {x: ax, y: ay, w: aw, h: ah};
        } catch (e) {}
        return null;
    }

    // The sheet opens the way the Notification Center does: the other blocks
    // drift away and fade, then the sheet starts EXACTLY over the rectangle of
    // the block you pressed (top-left pivot + translate + scale) and travels to
    // its own place and size while its text fades in. It reads as the pressed
    // block itself opening and morphing into the panel.
    function swapIn(onDone) {
        if (!detailRoot) {
            try { onDone && onDone(); } catch (e) {}
            return;
        }
        const myGen = gen;
        const kids = refreshMainKids() || [];
        morphBusy = true;
        // No pod for the sheet while it waits hidden: Liquid Glass must not
        // draw its glass until the morph has been parked on the pressed block.
        setSheetTag(false);
        // Never show an old/empty sheet while the blocks fade: hide it first.
        try {
            detailRoot.remove_all_transitions();
            detailRoot.hide();
            detailRoot.opacity = 0;
            detailRoot.set_pivot_point(0.5, 0.5);
            detailRoot.translation_x = 0;
            detailRoot.translation_y = 0;
            detailRoot.scale_x = 1;
            detailRoot.scale_y = 1;
        } catch (e) {}
        if (!anchorRect) anchorRect = anchorBox();
        const a = anchorRect;
        // The pressed block stays on screen: it is the one that morphs into
        // the sheet. Only the other blocks fade away, as in the Notification
        // Center: no movement, no scale, one property.
        morphStashed = [];
        const chain = a ? anchorChain(anchor) : [];
        const chainTop = chain.length ? chain[0] : null;
        for (const k of kids) {
            if (!k || k === detailRoot)
                continue;
            if (!a) {
                try { k.remove_all_transitions(); k.opacity = 255; k.hide(); } catch (e) {}
                continue;
            }
            if (chainTop && k === chainTop)
                continue;
            try {
                k.remove_all_transitions();
                k.ease({opacity: 0, duration: 80, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } catch (e) {}
        }
        if (a) {
            for (const w of (glassTagged || [])) {
                if (!w || w === anchor || w === detailRoot)
                    continue;
                try {
                    w.remove_all_transitions();
                    w.ease({opacity: 0, duration: 80, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                } catch (e) {}
            }
        }
        const finish = () => {
            try { onDone && onDone(); } catch (e) {}
        };
        const startMorph = () => {
            if (gen !== myGen) return;
            // Hide the tiles but keep `.mac-cc` itself visible: the detail
            // sheet is one of its children, so Liquid Glass treats it like them.
            // Clearing the fade transitions first stops work on hidden actors.
            for (const k of kids) {
                if (!k || k === detailRoot)
                    continue;
                if (chainTop && k === chainTop) {
                    // Keep the pressed block and its row on screen: the sheet
                    // is parked exactly over it and takes over from there.
                    hideOffChain(k, chain, glassTagged);
                    continue;
                }
                try {
                    k.remove_all_transitions();
                    k.opacity = 255;
                    k.hide();
                } catch (e) {}
            }
            // Park the sheet on the pressed block BEFORE showing it: the first
            // painted frame is already the small block, never the full sheet.
            try {
                detailRoot.remove_all_transitions();
                detailRoot.opacity = 0;
                let rw = 0, rh = 0;
                if (a) {
                    const host = ext._panel;
                    let rx = a.x, ry = a.y;
                    if (host) {
                        const [hx, hy] = host.get_transformed_position();
                        const [hw, hh] = host.get_transformed_size();
                        let padL = 22, padT = 22;
                        try {
                            const tn = host.get_theme_node();
                            if (tn) { padL = tn.get_padding(St.Side.LEFT); padT = tn.get_padding(St.Side.TOP); }
                        } catch (e) {}
                        rx = hx + padL;
                        ry = hy + padT;
                        rw = hw - padL * 2;
                        rh = hh - padT * 2;
                    }
                    if (rw > 2 && rh > 2) {
                        detailRoot.set_pivot_point(0, 0);
                        detailRoot.translation_x = a.x - rx;
                        detailRoot.translation_y = a.y - ry;
                        detailRoot.scale_x = Math.max(0.05, a.w / rw);
                        detailRoot.scale_y = Math.max(0.05, a.h / rh);
                    } else {
                        detailRoot.set_pivot_point(0.5, 0.5);
                        detailRoot.scale_x = 0.92;
                        detailRoot.scale_y = 0.92;
                    }
                }
            } catch (e) {}
            detailRoot.visible = true;
            // Start the morph only on the first allocated frame (the signal
            // runs before the paint of that frame, like the Notification
            // Center does): an ease created before the actor is mapped is lost.
            let allocId = 0;
            let started = false;
            const avvia = () => {
                if (started || gen !== myGen)
                    return;
                started = true;
                if (allocId) {
                    try { detailRoot.disconnect(allocId); } catch (e) {}
                    allocId = 0;
                }
                try {
                    detailRoot.remove_all_transitions();
                    if (a) {
                        // Park on the block using the sheet's FINAL origin (the
                        // panel's content corner): while the pressed row is
                        // still on screen the sheet is laid out lower down,
                        // and measuring it now put the start above the tile.
                        const host = ext._panel;
                        let rx = a.x, ry = a.y;
                        if (host) {
                            const [hx, hy] = host.get_transformed_position();
                            let padL = 22, padT = 22;
                            try {
                                const tn = host.get_theme_node();
                                if (tn) {
                                    padL = tn.get_padding(St.Side.LEFT);
                                    padT = tn.get_padding(St.Side.TOP);
                                }
                            } catch (e) {}
                            rx = hx + padL;
                            ry = hy + padT;
                        }
                        const fw = Math.max(1, detailRoot.width > 1 ? detailRoot.width : detailRoot.get_width());
                        const fh = Math.max(1, detailRoot.height > 1 ? detailRoot.height : detailRoot.get_height());
                        detailRoot.set_pivot_point(0, 0);
                        detailRoot.translation_x = a.x - rx;
                        detailRoot.translation_y = a.y - ry;
                        detailRoot.scale_x = Math.max(0.05, a.w / fw);
                        detailRoot.scale_y = Math.max(0.05, a.h / fh);
                        // Now that the first frame is already the small block,
                        // hide the pressed tile and hand the sheet back to
                        // Liquid Glass in the same call: the pod continues on
                        // the very same rectangle and grows with the ease.
                        try { if (chainTop) chainTop.hide(); } catch (e) {}
                        setSheetTag(true);
                        morphBusy = false;
                        detailRoot.ease({
                            translation_x: 0,
                            translation_y: 0,
                            scale_x: 1,
                            scale_y: 1,
                            duration: 300,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                            onComplete: () => {
                                if (gen !== myGen) return;
                                try {
                                    detailRoot.set_pivot_point(0.5, 0.5);
                                    detailRoot.translation_x = 0;
                                    detailRoot.translation_y = 0;
                                    detailRoot.scale_x = 1;
                                    detailRoot.scale_y = 1;
                                } catch (e) {}
                                try {
                                    jiggle(detailRoot, {amp: 0.012, cross: 0.45, response: 0.3, damping: 0.3, swap: true, drift: 2, tilt: 6});
                                } catch (e) {}
                                finish();
                            },
                        });
                    } else {
                        detailRoot.set_pivot_point(0.5, 0.5);
                        detailRoot.scale_x = 0.92;
                        detailRoot.scale_y = 0.92;
                        try { if (chainTop) chainTop.hide(); } catch (e) {}
                        setSheetTag(true);
                        morphBusy = false;
                        detailRoot.ease({
                            scale_x: 1,
                            scale_y: 1,
                            duration: 260,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                            onComplete: finish,
                        });
                    }
                    // The text arrives while the glass is still growing.
                    detailRoot.ease({opacity: 255, delay: 140, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                } catch (e) {
                    finish();
                }
            };
            try {
                allocId = detailRoot.connect('notify::allocation', () => avvia());
            } catch (e) {}
            try { detailRoot.queue_relayout && detailRoot.queue_relayout(); } catch (e) {}
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 34, () => { avvia(); return GLib.SOURCE_REMOVE; });
        };
        if (!a) {
            startMorph();
            return;
        }
        // 95ms: the others' fade is 90ms, so the layout does not change while
        // they are still half visible.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 95, () => {
            startMorph();
            return GLib.SOURCE_REMOVE;
        });
    }

    function resetMainInstant() {
        morphBusy = false;
        setSheetTag(false);
        unstashMorph();
        resetAllTiles();
        if (detailRoot) {
            try {
                detailRoot.hide();
                detailRoot.opacity = 0;
                detailRoot.scale_x = 1; detailRoot.scale_y = 1;
            } catch (e) {}
        }
        for (const k of (refreshMainKids() || [])) { try { k.show(); } catch (e) {} }
    }

    function open(kind, a) {
        try {
            if (closing) return true;
            // One opening per gesture: the same block can fire twice in the
            // same frame (click + release). The second call is ignored.
            const nowMs = Date.now();
            if (lastOpenKind === kind && nowMs - lastOpenMs < 400)
                return true;
            lastOpenKind = kind;
            lastOpenMs = nowMs;
            if (a) anchor = a;
            if (currentKind === kind && detailRoot && detailRoot.visible) { back(); return true; }
            gen++;
            const myGen = gen;
            if (!ensureRoot()) { resetMainInstant(); return false; }
            clear();
            // Lift the tile glass BEFORE the sheet starts to grow: with the
            // stripes mid-flight the pod pieces snap off during the motion
            // (that read as a different animation). Up front, the change of
            // scenery is one whole and the reveal motion stays the one motion.
            togGLassen(false);
            if (kind !== 'bluetooth') stopBtDiscovery();
            currentKind = kind;

            let list = null;
            let wifiSub = null;
            const macStyle = graficaMac;
            if (macStyle) {
                if (kind === 'wifi') {
                    const r = skeletonWifi();
                    list = r.list;
                    wifiSub = r.sub;
                }
                else if (kind === 'bluetooth') skeletonBluetooth();
                else if (kind === 'sound') skeletonSound();
                else if (kind === 'display') skeletonDisplay();
                else if (kind === 'focus') skeletonFocus();
                else { resetMainInstant(); return false; }
            } else if (kind === 'wifi') list = pulsarSkeletonWifi();
            else if (kind === 'bluetooth') list = pulsarSkeletonBluetooth();
            else if (kind === 'sound') pulsarSkeletonSimple(tr('sound', 'Sound'), () => {
                detailCont.add_child(section(tr('outputDevices', 'Output Devices')));
                const spk = makeGlyph('speaker', 16, h, 'mac-panel-icon');
                spk.set(true, false);
                spk.pulse();
                const out = mkSwitch(true, (on) => {
                    spk.set(on, true);
                    if (on) {
                        spk.pulse();
                        if (tiles.speaker) tiles.speaker.pulse();
                    }
                });
                detailCont.add_child(pulsarSwitchRow('audio-volume-high-symbolic', 'mac-chip-purple', tr('output', 'Output'), out, spk));
                detailCont.add_child(sep());
                detailCont.add_child(pulsarSettingsRow('gnome-control-center sound', tr('soundSettings', 'Sound Settings…'), 'mac-chip-purple'));
            });
            else if (kind === 'display') pulsarSkeletonSimple(tr('display', 'Display'), () => {
                const nightOn = !!(ext._colorSettings && ext._colorSettings.get_boolean('night-light-enabled'));
                const sun = makeGlyph('sun', 16, h, 'mac-panel-icon');
                sun.set(nightOn, false);
                const night = mkSwitch(nightOn, (on) => {
                    try { ext._colorSettings && ext._colorSettings.set_boolean('night-light-enabled', on); } catch (e) {}
                    sun.set(on, true);
                    syncTile('sun', true, on);
                    syncMainTiles();
                });
                detailCont.add_child(pulsarSwitchRow('weather-clear-night-symbolic', 'mac-chip-orange', tr('night', 'Night Shift'), night, sun));
                detailCont.add_child(sep());
                detailCont.add_child(pulsarSettingsRow('gnome-control-center display', tr('displaySettings', 'Display Settings…'), 'mac-chip-orange'));
            });
            else if (kind === 'focus') pulsarSkeletonSimple(tr('dnd', 'Focus'), () => {
                const dndOn = !!(ext._notifSettings && !ext._notifSettings.get_boolean('show-banners'));
                const moong = makeGlyph('moon', 16, h, 'mac-panel-icon');
                moong.set(dndOn, false);
                const sw = mkSwitch(dndOn, (on) => {
                    try { ext._notifSettings && ext._notifSettings.set_boolean('show-banners', !on); } catch (e) {}
                    moong.set(on, true);
                    syncTile('moon', true, on);
                    syncMainTiles();
                });
                detailCont.add_child(pulsarSwitchRow('notifications-disabled-symbolic', 'mac-chip-purple', tr('dndShort', 'Do Not Disturb'), sw, moong));
                detailCont.add_child(sep());
                detailCont.add_child(pulsarSettingsRow('gnome-control-center notifications', tr('notificationsSettings', 'Notification Settings…'), 'mac-chip-purple'));
            });
            else { resetMainInstant(); return false; }

            // Kick the data off a beat *after* the stretch starts, instead of when
            // it ends. The old reason to wait — the list was built in one blocking
            // batch that froze the reveal — is gone now that rows trickle in one at
            // a time (addRowStaggered), so the sheet can grow and fill in the same
            // motion. Bluetooth starts scanning right away so devices keep coming.
            if (kind === 'bluetooth') startBtDiscovery();
            swapIn(null);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
                if (gen !== myGen) return GLib.SOURCE_REMOVE;
                if (kind === 'wifi' && list)
                    populateWifi(list, myGen, true, macStyle ? wifiSub : null).catch(e => fail(e, 'wifi'));
                else if (!macStyle && kind === 'bluetooth' && list) {
                    populateBluetooth(list, myGen, true).catch(e => fail(e, 'bluetooth'));
                    for (const t of [1500, 3000, 6000, 10000]) {
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, t, () => {
                            if (gen === myGen && currentKind === 'bluetooth' && detailRoot && detailRoot.visible)
                                populateBluetooth(list, myGen, false).catch(() => {});
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
            return true;
        } catch (e) {
            fail(e, 'open ' + kind);
            try { resetMainInstant(); } catch (e2) {}
            return false;
        }
    }

    function back() {
        gen++;
        currentKind = null;
        stopBtDiscovery();
        if (!detailRoot) {
            anchor = null;
            return;
        }

        const a = anchorRect || anchorBox();
        const anchActor = anchor;
        const anchChain = anchActor ? anchorChain(anchActor) : [];
        const myGen = gen;
        morphBusy = false;
        setSheetTag(true);
        detailRoot.remove_all_transitions();

        // The tiles must stay hidden while the sheet contracts back into the
        // pill. They sit *behind* the glass, so revealing them early made the
        // whole tile grid show through the shrinking pod — the "you can see it
        // underneath" the user complained about.
        //
        // Mirror of the reveal: the sheet's content goes first (opacity does not
        // touch the glass), the bare sheet travels back into the exact
        // rectangle of the pill, and only then do the tiles come back, growing
        // out of their own centre.
        let fx = 0;
        let fy = 0;
        let fw = 1;
        let fh = 1;
        try {
            const [tpx, tpy] = detailRoot.get_transformed_position();
            fx = tpx - detailRoot.translation_x;
            fy = tpy - detailRoot.translation_y;
            fw = Math.max(1, detailRoot.width > 1 ? detailRoot.width : detailRoot.get_width());
            fh = Math.max(1, detailRoot.height > 1 ? detailRoot.height : detailRoot.get_height());
        } catch (e) {}
        detailRoot.set_pivot_point(0, 0);
        detailRoot.ease({opacity: 0, duration: 90, mode: EASE});
        const tx = a ? a.x - fx : 0;
        const ty = a ? a.y - fy : 0;
        const sx = a ? Math.max(0.05, a.w / fw) : 0.82;
        const sy = a ? Math.max(0.05, a.h / fh) : 0.82;
        detailRoot.ease({
            translation_x: tx,
            translation_y: ty,
            scale_x: sx,
            scale_y: sy,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onComplete: () => {
                if (gen !== myGen) return;
                try {
                    detailRoot.hide();
                    detailRoot.remove_all_transitions();
                    detailRoot.set_pivot_point(0.5, 0.5);
                    detailRoot.translation_x = 0;
                    detailRoot.translation_y = 0;
                    detailRoot.scale_x = 1;
                    detailRoot.scale_y = 1;
                    detailRoot.opacity = 255;
                } catch (e) {}
                anchor = null;
                anchorRect = null;
                setSheetTag(false);
                // The sheet has fully contracted: the tile glass comes back
                // in step with the tiles growing out of their own centre,
                // not 120 ms later mid-fade like the ticker fallback did.
                togGLassen(true);
                unstashMorph();
                const kidsBack = refreshMainKids() || [];
                for (const k of kidsBack) {
                    try {
                        k.remove_all_transitions();
                        k.opacity = 255;
                        k.scale_x = 1;
                        k.scale_y = 1;
                        k.translation_x = 0;
                        k.translation_y = 0;
                        k.show();
                    } catch (e) {}
                }
                // The pressed block is already back in its place (it is the
                // one that just shrank into its tile): it shows at once, the
                // other tiles grow back out of their centre.
                const backTiles = [];
                const raccogli = (node) => {
                    try {
                        for (const ch of node.get_children()) {
                            if (ch === detailRoot)
                                continue;
                            if (ch instanceof St.Widget && ch.has_style_class_name('quick-toggle'))
                                backTiles.push(ch);
                            raccogli(ch);
                        }
                    } catch (e) {}
                };
                if (ext._panel)
                    raccogli(ext._panel);
                for (const t of backTiles) {
                    try {
                        t.remove_all_transitions();
                        t.translation_x = 0;
                        t.translation_y = 0;
                        t.scale_x = 1;
                        t.scale_y = 1;
                        t.opacity = 255;
                        t.show();
                    } catch (e) {}
                }
                for (const t of backTiles) {
                    if (!anchActor || t === anchActor)
                        continue;
                    try {
                        t.opacity = 0;
                        t.scale_x = 0.96;
                        t.scale_y = 0.96;
                        t.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 150, mode: EASE});
                    } catch (e) {}
                }
                void anchChain;
            },
        });
    }

    // Instant return to the CC tiles (top-bar CC button pressed while a detail
    // is open): no slide, no scale, just the normal glass blur back.
    function backInstant() {
        gen++;
        currentKind = null;
        stopBtDiscovery();
        lastOpenKind = null;
        lastOpenMs = 0;
        morphBusy = false;
        setSheetTag(false);
        unstashMorph();
        resetAllTiles();
        if (detailRoot) {
            try {
                detailRoot.remove_all_transitions();
                detailRoot.hide();
                detailRoot.opacity = 0;
                detailRoot.set_pivot_point(0.5, 0.5);
                detailRoot.translation_x = 0;
                detailRoot.translation_y = 0;
                detailRoot.scale_x = 1;
                detailRoot.scale_y = 1;
            } catch (e) {}
        }
        anchor = null;
        anchorRect = null;
        togGLassen(true);
        for (const k of (refreshMainKids() || [])) {
            try {
                k.remove_all_transitions();
                k.opacity = 255;
                k.scale_x = 1;
                k.scale_y = 1;
                k.translation_x = 0;
                k.translation_y = 0;
                k.show();
            } catch (e) {}
        }
    }

    function close() {
        closing = true;
        gen++;
        currentKind = null;
        morphBusy = false;
        setSheetTag(false);
        unstashMorph();
        resetAllTiles();
        // A pod pulled when the panel closes must not stay off its place.
        endTug();
        stopBtDiscovery();
        if (detailRoot) {
            try {
                detailRoot.hide();
                detailRoot.remove_all_transitions();
                detailRoot.opacity = 0;
                detailRoot.set_pivot_point(0.5, 0.5);
                detailRoot.translation_x = 0;
                detailRoot.translation_y = 0;
                detailRoot.scale_x = 1;
                detailRoot.scale_y = 1;
            } catch (e) {}
        }
        togGLassen(true);
        for (const k of (refreshMainKids() || [])) { try { k.remove_all_transitions(); k.show(); k.opacity = 255; k.scale_x = 1; k.scale_y = 1; k.translation_x = 0; k.translation_y = 0; } catch (e) {} }
        try { anchor = null; anchorRect = null; } catch (e) {}
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => { closing = false; return GLib.SOURCE_REMOVE; });
    }

    function destroy() {
        gen++;
        endTug();
        stopPointerWatch();
        if (editStageId) {
            try { global.stage.disconnect(editStageId); } catch (e) {}
            editStageId = 0;
        }
        if (detailClickId) {
            try { global.stage.disconnect(detailClickId); } catch (e) {}
            detailClickId = 0;
        }
        stopTilePoll();
        if (schemeId && iface) {
            try { iface.disconnect(schemeId); } catch (e) {}
            schemeId = 0;
        }
        if (themeId && iface) {
            try { iface.disconnect(themeId); } catch (e) {}
            themeId = 0;
        }
        try { accentMon?.cancel(); } catch (e) {}
        accentMon = null;
        if (menuId) {
            try { ext._qs.menu.disconnect(menuId); } catch (e) {}
            menuId = 0;
        }
        for (const k of Object.keys(tiles))
            delete tiles[k];
        for (const k of Object.keys(tileState))
            delete tileState[k];
        try { detailRoot && detailRoot.destroy(); } catch (e) {}
        detailRoot = null; detailCont = null; mainKids = null;
    }

    /* ---------- reactivate sliders without any relogin ----------
     * The gliding bars live in extension.js, and the shell caches that module:
     * only pannelli.js reloads on disable/enable. When the running
     * extension.js still lacks the built-in glide (no `_hasGlide` marker, so
     * no logout happened yet), this module takes the system-driven jumps over
     * by itself: a jump pulls the bar back and then glides to the new value.
     * Once extension.js is fresh it carries the marker, and the hook stays
     * off so the two never fight over the same bar. */
    function attaccaGlide(slider) {
        if (!slider || slider._glideHook)
            return;
        slider._glideHook = true;
        let last = Number.isFinite(slider.value) ? slider.value : 0;
        let dragging = false, gid = 0, mine = false;
        slider.connect('drag-begin', () => {
            dragging = true;
            if (gid) { GLib.source_remove(gid); gid = 0; }
        });
        slider.connect('drag-end', () => { dragging = false; });
        slider.connect('notify::value', () => {
            const v = slider.value;
            if (mine) { last = v; return; }
            if (dragging) { last = v; return; }
            if (Math.abs(v - last) < 0.015) { last = v; return; }
            // A jump the user did not make: pull back, then glide there.
            const from = last, to = Math.max(0, Math.min(1, v));
            mine = true;
            slider.value = Math.max(0, Math.min(1, from));
            mine = false;
            if (gid) GLib.source_remove(gid);
            const t0 = GLib.get_monotonic_time() / 1000, DUR = 200;
            gid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                gid = 0;
                if (dragging)
                    return GLib.SOURCE_REMOVE;
                const p = Math.min((GLib.get_monotonic_time() / 1000 - t0) / DUR, 1);
                const e = 1 - Math.pow(1 - p, 3);
                mine = true;
                slider.value = from + (to - from) * e;
                mine = false;
                if (p >= 1)
                    return GLib.SOURCE_REMOVE;
                return GLib.SOURCE_CONTINUE;
            });
        });
    }
    function installaGlide() {
        if (ext._hasGlide)
            return;
        let tries = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            let trovati = 0;
            for (const s of [ext._display?.slider, ext._sound?.slider])
                if (s) { trovati++; attaccaGlide(s); }
            // The sliders are built synchronously, so two passes are plenty;
            // keep polling a while for slow machines, then give up quietly.
            return (trovati >= 2 || ++tries > 25) ? GLib.SOURCE_REMOVE : GLib.SOURCE_CONTINUE;
        });
    }

    /* ---------- pod tags follow the sheet ----------
     * The sheet lives inside the menu, where the tiles sit: while it is
     * visible, Liquid Glass keeps treating the tagged pods as its glass
     * regions and paints a dark refraction cap right over the sheet's rows,
     * so every symbol inside looks like it carries a black gradient. While a
     * sheet shows, the `.quick-toggle` tag is lifted from the pods (the clean
     * sheet look stays, LG's own pod glass waits), and the tag is restored
     * when back on the tile grid so the glass returns there. A ticker re-applies
     * whatever state is current, so reopen/refresh paths self-heal. */
    let glassTagged = null;
    /* The AO penumbra (the inner ~7.5px dark band) reads as a second border
     * on every pod: the widget's own CSS border outside, the AO ring inside.
     * LG's own fix pins `ao_intensity` at glass creation, but the cached
     * manager only rebuilds at logout — so the same pin is installed LIVE on
     * every toggles glass found in the CC menu and the notification drawer
     * (its manager shares the class, so one lookup covers both). The rest of
     * the suite keeps the AO from the prefs; the ticker self-heals new glass. */
    let _pinati = new WeakSet();
    let _pinCount = 0;
    /* Keep only the AO pin live: LG's AO penumbra reads as a second border
     * on CC/NC toggles; forcing ao_intensity to 0 removes it without
     * touching region size/radius so the glass stays exactly as before. */
    /* Tiny outward expansion so the glass reaches the widget's CSS border
     * without spilling over it (half-millimetre scale). */
    const GLASS_GROW = 0;
    /* The NC drawer's pieces are small: the edge light of the shader is what
     * gives each of them its shape there, so it is raised a little on that
     * glass only. Every glass owns its own uniforms, so the desktop widgets,
     * the dock, the OSD and the top bar keep exactly the glass they have.
     * `rim_directional_power` keeps that light on the lit (top) edge instead of
     * turning it into a ring all the way round; the bottom gets only what is
     * left. Shipped values: rim 0.55, light colour 0.55, directional 0.0. */
    const NC_RIM = {
        rim_intensity: 0.70,
        rim_light_color_intensity: 0.68,
        rim_directional_power: 1.20,
    };

    /* ---------- Liquid Glass vs. CSS gradients (Mac and PulsarOS) ----------
     * In St `background-gradient-start` IS the node's background color, so the
     * inline `background-color: transparent !important` that Liquid Glass writes
     * on every pod descendant (ToggleStyles._overrideSubStyles) turns every
     * two-stop gradient inside a pod into a fade from transparent at the top to
     * the colour at the bottom: the dark "veil" over switches, knobs, chips,
     * circles and glyphs. Plain background colours are still left to Liquid
     * Glass (the glass shows through, as tuned); actors whose CSS declares a
     * gradient keep their style untouched. ToggleStyles asks `_hasOverride()`
     * before every write, so reporting true for them is enough; the sub-actors
     * already cached in `styledSubs` are dropped so `_resamplePod` cannot
     * re-apply the override behind our back. */
    const LG_OVERRIDE_INLINE = 'background-color: transparent !important;';
    const _gradCache = new WeakMap();
    function _senzaOverride(style) {
        if (!style || !style.includes(LG_OVERRIDE_INLINE))
            return null;
        return style.replace(LG_OVERRIDE_INLINE, '').trim();
    }
    function _gradienteNostro(actor) {
        if (!(actor instanceof St.Widget))
            return false;
        let cls = '';
        try { cls = actor.get_style_class_name?.() || ''; } catch (e) {}
        const cached = _gradCache.get(actor);
        if (cached && cached.cls === cls)
            return cached.on;
        let on = false;
        try {
            const dead = typeof actor.is_destroyed === 'function'
                ? actor.is_destroyed() : actor.is_destroyed;
            const p = ext._panel;
            const pDead = !p || (typeof p.is_destroyed === 'function' ? p.is_destroyed() : p.is_destroyed);
            if (!dead && !pDead && p.contains(actor)) {
                const live = actor.get_style() || '';
                const clean = _senzaOverride(live);
                if (clean !== null) {
                    try { actor.set_style(clean || null); } catch (e) {}
                }
                const tn = actor.get_theme_node?.();
                if (tn?.get_background_gradient) {
                    const g = tn.get_background_gradient();
                    const type = Array.isArray(g) ? g[0] : g;
                    on = typeof type === 'number' && type !== St.GradientType.NONE;
                }
            }
        } catch (e) {}
        _gradCache.set(actor, {cls, on});
        return on;
    }
    function _pulisciEntryGlass(entry) {
        if (!entry || !Array.isArray(entry.styledSubs))
            return;
        for (let i = entry.styledSubs.length - 1; i >= 0; i--) {
            const rec = entry.styledSubs[i];
            const a = rec?.actor;
            if (!a || !_gradienteNostro(a))
                continue;
            entry.styledSubs.splice(i, 1);
            try { if (rec.destroyId) a.disconnect(rec.destroyId); } catch (e) {}
            try {
                const cur = _senzaOverride(a.get_style() || '');
                if (cur !== null) a.set_style(cur || null);
            } catch (e) {}
        }
    }
    function _shimLiquidGlass(lg) {
        for (const mgr of [lg?._quickSettingsManager ?? null, lg?._notificationCenterGlass ?? null]) {
            const ts = mgr?._toggleStyles;
            if (!ts || typeof ts._hasOverride !== 'function' || typeof ts._overrideSubStyles !== 'function')
                continue;
            if (!ts._macGradShim) {
                ts._macGradShim = true;
                const origHas = ts._hasOverride.bind(ts);
                ts._hasOverride = (actor) => {
                    let had = false;
                    try { had = origHas(actor); } catch (e) {}
                    let grad = false;
                    try { grad = ts._macGradCheck ? ts._macGradCheck(actor) : false; } catch (e) {}
                    return grad || had;
                };
                const origOver = ts._overrideSubStyles.bind(ts);
                ts._overrideSubStyles = (entry, pod) => {
                    origOver(entry, pod);
                    try { ts._macGradPulisci ? ts._macGradPulisci(entry) : null; } catch (e) {}
                };
            }
            // The extension can be re-enabled without Liquid Glass reloading:
            // point the existing wrappers at THIS module instance's hooks.
            ts._macGradCheck = _gradienteNostro;
            ts._macGradPulisci = _pulisciEntryGlass;
            try {
                if (ts._toggleRegions instanceof Map)
                    for (const entry of ts._toggleRegions.values())
                        _pulisciEntryGlass(entry);
            } catch (e) {}
        }
    }

    function pinnaAO() {
        /* LG's state object owns both toggles managers (the CC menu and the
         * NC drawer share the class), and each manager owns its glass
         * directly — no actor hunting needed. */
        const lg = Main.extensionManager?.lookup?.(LG_UUID)?.stateObj ?? null;
        try { _shimLiquidGlass(lg); } catch (e) {}
        for (const mgr of [lg?._quickSettingsManager ?? null, lg?._notificationCenterGlass ?? null]) {
            const glass = mgr?.glass ?? null;
            if (!glass || _pinati.has(glass))
                continue;
            const uniforms = glass._renderer?.uniforms;
            if (!uniforms?.set)
                continue;
            try {
                const isNC = mgr === (lg?._notificationCenterGlass ?? null);
                const isQS = !isNC;
                // Write through UniformState itself: Liquid Glass wraps
                // uniforms.set to pin ao_intensity at 0 on this glass, which
                // also swallowed our Mac AO ring (ao_intensity). The raw
                // setter reaches the shader and keeps the wrapper from
                // stacking on every disable/enable.
                const rawSet = Object.getPrototypeOf(uniforms)?.set;
                const setUniform = rawSet ? rawSet.bind(uniforms)
                    : uniforms.set.bind(uniforms);
                if (isQS) {
                    // Remember what Liquid Glass itself puts in the uniforms the
                    // Mac preset overrides, so PulsarOS gets them back untouched.
                    try {
                        for (const k of Object.keys(VETRO_MAC)) {
                            if (uniforms.values?.has?.(k))
                                vetroOrig[k] = uniforms.values.get(k);
                        }
                    } catch (e) {}
                }
                uniforms.set = (k, v) => {
                    if (isQS) {
                        // No drop shadow on the CC / popup glass (Pulsar and Mac).
                        if (k === 'shadow_intensity' || k === 'shadow_radius')
                            return setUniform(k, 0.0);
                        if (graficaMac)
                            return setUniform(k, Object.prototype.hasOwnProperty.call(VETRO_MAC, k) ? VETRO_MAC[k] : v);
                        if (k === 'ao_intensity')
                            return setUniform(k, 0.0);
                        return setUniform(k, v);
                    }
                    return setUniform(k, k === 'ao_intensity' ? 0.0
                        : (k in NC_RIM) ? NC_RIM[k] : v);
                };
                if (isQS) {
                    vetroQS = uniforms;
                    vetroGlass = glass;
                    try {
                        vetroOrigBlur = lg?.get_int?.('quick-settings-blur-radius') ?? 2;
                    } catch (e) { vetroOrigBlur = 2; }
                    refrescaVetro();
                    // The Mac backdrop lives outside the pod bodies, so the
                    // composite rect has to cover its box too. Reinstall the
                    // override from the prototype on every enable: keeping the
                    // old closure behind a flag left the first (broken) patch
                    // in place after a hot reload.
                    try {
                        const geo = glass._renderer?.geometry;
                        if (geo) {
                            const proto = Object.getPrototypeOf(geo);
                            const baseCR = (proto && proto.compositeRect
                                ? proto.compositeRect : geo.compositeRect).bind(geo);
                            geo.compositeRect = () => {
                                const r = baseCR();
                                if (!r || !graficaMac || !macBgRect)
                                    return r;
                                try {
                                    const vals = glass._renderer?.uniforms?.values;
                                    const resW = vals?.get?.('resolution_x') ?? 0;
                                    const resH = vals?.get?.('resolution_y') ?? 0;
                                    if (resW >= 1 && resH >= 1) {
                                        const x0 = Math.max(0, Math.floor(Math.min(r[0], macBgRect[0])));
                                        const y0 = Math.max(0, Math.floor(Math.min(r[1], macBgRect[1])));
                                        const x1 = Math.min(Math.round(resW), Math.ceil(Math.max(r[0] + r[2], macBgRect[0] + macBgRect[2])));
                                        const y1 = Math.min(Math.round(resH), Math.ceil(Math.max(r[1] + r[3], macBgRect[1] + macBgRect[3])));
                                        if (x1 - x0 >= 2 && y1 - y0 >= 2)
                                            return [x0, y0, x1 - x0, y1 - y0];
                                    }
                                } catch (e) {}
                                return r;
                            };
                        }
                    } catch (e) {}
                    // The Mac rim lives in glass.frag (St only supports one
                    // box-shadow, so CSS could not draw both the white rim and
                    // the black edge). Reload the shader from disk once so
                    // disable/enable of this extension is enough to pick it up.
                    try {
                        const pipes = glass._renderer?.pipelines;
                        if (pipes?.load && !shaderMacRim) {
                            shaderMacRim = true;
                            const dir = GLib.build_filenamev([GLib.get_user_data_dir(),
                                'gnome-shell', 'extensions', LG_UUID]);
                            pipes.load(dir).then(() => {
                                try { glass._renderer.reloadShaders?.(); } catch (e) {}
                            }).catch(() => { shaderMacRim = false; });
                        }
                    } catch (e) {}
                } else {
                    uniforms.set('ao_intensity', 0.0);
                    for (const [k, v] of Object.entries(NC_RIM))
                        uniforms.set(k, v);
                }
                // Same for setGlassRegions: replace our previous override
                // instead of wrapping it, so a hot reload does not leave the
                // old Mac-backdrop values (and their old uniforms) in the
                // chain.
                const gproto = Object.getPrototypeOf(glass);
                const origRegions = (gproto && gproto.setGlassRegions
                    ? gproto.setGlassRegions : glass.setGlassRegions).bind(glass);
                glass.setGlassRegions = (rs) => {
                    const list = (rs ?? []).map((r) => ({
                        ...r,
                        x: r.x - GLASS_GROW,
                        y: r.y - GLASS_GROW,
                        w: r.w + GLASS_GROW * 2,
                        h: r.h + GLASS_GROW * 2,
                    }));
                    try {
                        if (isQS) {
                            let on = 0;
                            let cx = 0, cy = 0, hw = 0, hh = 0;
                            let bgRect = null;
                            // Region boxes carry 20px of shader padding
                            // around the visible pod. The backdrop covers
                            // the visible pods plus a little margin (GROW),
                            // then fades out over FEATHER px so there is no
                            // visible boundary: the blur reads as a soft
                            // gradient from 0 (wallpaper) to full blur.
                            const PAD = 20, GROW = -30, FEATHER = 72;
                            if (graficaMac && list.length) {
                                let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
                                for (const r of list) {
                                    if (r.x < x0) x0 = r.x;
                                    if (r.y < y0) y0 = r.y;
                                    if (r.x + r.w > x1) x1 = r.x + r.w;
                                    if (r.y + r.h > y1) y1 = r.y + r.h;
                                }
                                const bx0 = x0 + PAD, by0 = y0 + PAD;
                                const bx1 = x1 - PAD, by1 = y1 - PAD;
                                if (Number.isFinite(x0) && bx1 > bx0 && by1 > by0) {
                                    cx = (bx0 + bx1) / 2;
                                    cy = (by0 + by1) / 2;
                                    hw = (bx1 - bx0) / 2 + GROW;
                                    hh = (by1 - by0) / 2 + GROW;
                                    on = 1;
                                    bgRect = [cx - hw - FEATHER, cy - hh - FEATHER,
                                        (hw + FEATHER) * 2, (hh + FEATHER) * 2];
                                }
                            }
                            macBgRect = bgRect;
                            uniforms.set('mac_bg', on);
                            if (on) {
                                uniforms.set('mac_bg_cx', cx);
                                uniforms.set('mac_bg_cy', cy);
                                uniforms.set('mac_bg_hw', hw);
                                uniforms.set('mac_bg_hh', hh);
                                uniforms.set('mac_bg_radius', 48);
                                uniforms.set('mac_bg_feather', FEATHER);
                            }
                        }
                    } catch (e) {}
                    return origRegions(list);
                };
                _pinati.add(glass);
                _pinCount++;
            } catch (e) {}
        }
    }
    function setSheetTag(on) {
        try {
            if (!detailRoot || detailRoot.is_destroyed)
                return;
            if (on) {
                if (!detailRoot.has_style_class_name('quick-toggle'))
                    detailRoot.add_style_class_name('quick-toggle');
                sheetTagged = true;
            } else {
                if (detailRoot.has_style_class_name('quick-toggle'))
                    detailRoot.remove_style_class_name('quick-toggle');
                sheetTagged = false;
            }
        } catch (e) {}
    }
    function togGLassen(on) {
        try {
            if (on) {
                if (glassTagged)
                    for (const w of glassTagged) {
                        try { if (!w.is_destroyed && !w.has_style_class_name('quick-toggle')) w.add_style_class_name('quick-toggle'); } catch (e) {}
                    }
                glassTagged = null;
                return;
            }
            if (glassTagged)
                return;
            glassTagged = [];
            const walk = (a) => {
                // The sheet keeps its own pod tag: it is what paints the
                // frosted-glass look of the open panel. Only the tiles lift.
                if (a === detailRoot)
                    return;
                if (a instanceof St.Widget && a.has_style_class_name('quick-toggle')) {
                    a.remove_style_class_name('quick-toggle');
                    glassTagged.push(a);
                }
                for (const ch of a.get_children())
                    walk(ch);
            };
            if (ext._panel)
                walk(ext._panel);
        } catch (e) { fail(e, 'togGLassen'); }
    }
    /* Smooth hover follow at ~30 Hz: the 120 ms glass ticker was too coarse
     * and made the enlargement look delayed and choppy. */
    let hoverTick = 0;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
        try {
            if (ext._panel) {
                const gone = typeof ext._panel.is_destroyed === 'function'
                    ? ext._panel.is_destroyed()
                    : ext._panel.is_destroyed === true;
                if (gone)
                    return GLib.SOURCE_REMOVE;
            } else if (++hoverTick > 60) {
                return GLib.SOURCE_REMOVE;
            }
            syncHoverZoom();
        } catch (e) { fail(e, 'hover ticker'); }
        return GLib.SOURCE_CONTINUE;
    });

    let vetroTick = 0;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
        try {
            // Be patient: _panel exists a moment after crea(); give up only
            // once the instance this ticker belongs to is gone for sure.
            if (ext._panel) {
                const gone = typeof ext._panel.is_destroyed === 'function'
                    ? ext._panel.is_destroyed()
                    : ext._panel.is_destroyed === true;
                if (gone)
                    return GLib.SOURCE_REMOVE;
            } else if (++vetroTick > 60) {
                return GLib.SOURCE_REMOVE;
            }
            pinnaAO();
            syncChevrons();
            const sheetUp = !!(detailRoot?.visible && detailRoot?.mapped);
            if (!morphBusy)
                togGLassen(!sheetUp);
        } catch (e) { fail(e, 'vetro ticker'); }
        return GLib.SOURCE_CONTINUE;
    });

    // The tiles are built by extension.js right after crea() returns, so
    // decorate them once the panel exists (this idle callback runs when
    // enable() has finished).
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        loadStile();
        applyAnimazione();
        applyGrafica();
        stampTheme();
        decorateTiles();
        installaGlide();
        return GLib.SOURCE_REMOVE;
    });


    const api = {open, close, destroy, back};
    // `anchor` is a private closure variable. The shell caches extension.js, so
    // an older build can still be running until the next login; that build sets
    // the anchor through `ext._pan._anchor = <tile>` and then calls open(). Expose
    // a property for it so that path works alongside the newer explicit argument.
    Object.defineProperty(api, '_anchor', {
        get() { return anchor; },
        set(v) { anchor = v; },
        configurable: true,
    });
    return api;
}
