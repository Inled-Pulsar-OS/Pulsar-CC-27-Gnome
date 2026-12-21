/* Small pieces shared by the FlyDrop and FlyPlay widgets of the Control Center.
 *
 * Strings: both widgets use the gettext domain of the FlyDrop package
 * ("flydrop", catalogues in /usr/share/locale), not the STRINGS table of
 * extension.js. English is the msgid; a missing catalogue shows English. */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {domain} from 'gettext';

const D = domain('flydrop');
export const _ = (s) => D.gettext(s);
export const ngettext = (a, b, n) => D.ngettext(a, b, n);

const NONE = Gio.DBusCallFlags.NONE;

/* A session-bus method call as a promise. `params` is a GLib.Variant tuple or
 * null. Rejects (never throws synchronously) so callers can degrade. */
export function dbusCall(name, path, iface, method, params = null, timeout = 5000) {
    return new Promise((resolve, reject) => {
        try {
            Gio.DBus.session.call(name, path, iface, method, params, null, NONE,
                timeout, null, (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        } catch (e) {
            reject(e);
        }
    });
}

export function dbusPropGet(name, path, iface, prop) {
    return dbusCall(name, path, 'org.freedesktop.DBus.Properties', 'Get',
        new GLib.Variant('(ss)', [iface, prop]))
        .then(v => v.get_child_value(0).get_variant().unpack());
}

/* Is somebody on the session bus under this name? */
export function nameHasOwner(name) {
    return dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'NameHasOwner', new GLib.Variant('(s)', [name]))
        .then(v => v.deepUnpack()[0]).catch(() => false);
}

/* Can the name be started by D-Bus activation? */
export function nameActivatable(name) {
    return dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'ListActivatableNames')
        .then(v => v.deepUnpack()[0].includes(name)).catch(() => false);
}

export function startByName(name) {
    return dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'StartServiceByName', new GLib.Variant('(su)', [name, 0]), 15000)
        .then(v => v.deepUnpack()[0]);
}

/* Subscribes and returns an unsubscribe function. */
export function subscribe(sender, iface, member, path, cb) {
    const id = Gio.DBus.session.signal_subscribe(sender, iface, member, path, null,
        Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _m, params) => {
            try {
                cb(params);
            } catch (e) {
                console.warn(`macos-cc: ${member} handler: ${e}`);
            }
        });
    return () => Gio.DBus.session.signal_unsubscribe(id);
}

/* ---- widgets ----
 * Fills inside the detail sheet are written as gradients in stylesheet.css (see
 * the note there: Liquid Glass wipes background-color on every St.Widget of a
 * pod), so these only set style classes. */
export function mkButton(label, onClick, kind = '') {
    const b = new St.Button({
        style_class: `mac-fly-btn ${kind ? `mac-fly-btn-${kind}` : ''}`,
        can_focus: true,
        reactive: true,
        x_expand: true,
        label,
    });
    b.connect('clicked', () => onClick());
    return b;
}

export function mkLabel(text, cls, lines = 1) {
    const l = new St.Label({text: String(text), style_class: cls, x_expand: true});
    const ct = l.clutter_text;
    ct.ellipsize = Pango.EllipsizeMode.END;
    if (lines > 1) {
        ct.line_wrap = true;
        ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        ct.set_single_line_mode?.(false);
    }
    return l;
}

export function mkCard() {
    return new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'mac-fly-card',
        x_expand: true,
    });
}

export function clearBox(box) {
    for (const c of box.get_children()) {
        box.remove_child(c);
        c.destroy();
    }
}

/* GObject wrappers have no `is_destroyed` in this GJS: the reliable test (and
 * the only one that does not log a CRITICAL by touching the disposed object) is
 * the wrapper's own description, which says "(DISPOSED)" / "(FINALIZED)". */
const _gobjectToString = GObject.Object.prototype.toString;
export function alive(actor) {
    if (!actor)
        return false;
    try {
        const d = _gobjectToString.call(actor);
        return !(d.includes('(DISPOSED)') || d.includes('(FINALIZED)'));
    } catch (e) {
        return false;
    }
}

/* A continuously spinning icon for "loading" (refresh / rescan buttons).
 * start() turns the icon round and round, stop() puts it back at rest; it also
 * stops by itself when the icon is destroyed, so nothing keeps running (or
 * touches a disposed actor) after the page is gone. */
const SPIN_MS = 900;
export function spinner(icon) {
    let on = false;
    let wait = 0;                    // pending retry / next-turn timer
    const later = (ms, fn) => {
        if (wait)
            GLib.source_remove(wait);
        wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            wait = 0;
            fn();
            return GLib.SOURCE_REMOVE;
        });
    };
    const turn = (fromDeg = 0) => {
        if (!on || !alive(icon))
            return;
        // An actor that is not on screen yet finishes an ease at once, and its
        // onComplete would call turn() again for ever: wait until it is shown.
        if (!icon.mapped) {
            later(80, () => turn(fromDeg));
            return;
        }
        icon.rotation_angle_z = fromDeg;
        icon.ease({
            rotation_angle_z: 360, duration: Math.max(30, SPIN_MS * (360 - fromDeg) / 360),
            mode: Clutter.AnimationMode.LINEAR,
            // The next turn goes through a timer, never a direct recursion
            // (animations switched off complete immediately too).
            onComplete: () => later(1, () => turn(0)),
        });
    };
    const halt = () => {
        on = false;
        if (wait) {
            GLib.source_remove(wait);
            wait = 0;
        }
    };
    const stop = () => {
        halt();
        if (alive(icon)) {
            icon.remove_all_transitions();
            icon.rotation_angle_z = 0;
        }
    };
    try { icon.set_pivot_point(0.5, 0.5); } catch (e) { /* no pivot: still spins */ }
    icon.connect('destroy', halt);
    return {
        start(fromDeg = 0) {
            if (on || !alive(icon))
                return;
            on = true;
            turn(fromDeg);
        },
        stop,
        get spinning() { return on; },
    };
}

/* A refresh button for a page: the icon spins from the click until `work()`
 * (a function returning a promise) ends, and a second click meanwhile does
 * nothing. `minMs` keeps the spin visible when the answer is instant.
 *
 * Pages that rebuild themselves while the work runs share a `state` object
 * ({since: 0}) between their rebuilds: a button created while the work is
 * running continues the same turn instead of restarting, and `onDone` lets the
 * page rebuild once more when it ends. */
export function mkRefreshButton(work, {minMs = 800, styleClass = 'mac-refresh-btn',
    state = {since: 0, spin: null}, onDone = null} = {}) {
    const icon = new St.Icon({icon_name: 'view-refresh-symbolic', style_class: 'mac-refresh-icon'});
    const btn = new St.Button({style_class: styleClass, can_focus: true, reactive: true,
        x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER, child: icon});
    const spin = spinner(icon);
    state.spin = spin;
    const now = () => GLib.get_monotonic_time() / 1000;
    if (state.since)
        spin.start(((now() - state.since) % SPIN_MS) / SPIN_MS * 360);
    btn.connect('clicked', () => {
        if (state.since)
            return;
        state.since = now();
        state.spin = spin;
        spin.start();
        const done = () => {
            const wait = Math.max(0, minMs - (now() - state.since));
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
                state.since = 0;
                if (state.spin && alive(state.spin._icon))
                    state.spin.stop();
                try { onDone?.(); } catch (e) { /* page gone */ }
                return GLib.SOURCE_REMOVE;
            });
        };
        let p;
        try { p = Promise.resolve(work()); } catch (e) { p = Promise.reject(e); }
        p.then(done, done);
    });
    spin._icon = icon;
    btn._spin = spin;
    return btn;
}

/* A session-bus name + object that other programs call to open a page of the
 * Control Center (es.pulsaros.FlyDrop.Shell, org.pulsaros.FlyPlay.Shell).
 * `impl` maps method names to functions. Returns destroy(): it unexports the
 * object and releases the name, so a disable/enable cycle leaves nothing behind
 * (and the name is free for the next enable()). */
export function ownShell(name, path, xml, impl) {
    let exported = null;
    let dead = false;
    const id = Gio.bus_own_name(Gio.BusType.SESSION, name, Gio.BusNameOwnerFlags.NONE,
        (conn) => {
            if (dead)
                return;
            try {
                exported = Gio.DBusExportedObject.wrapJSObject(xml, impl);
                exported.export(conn, path);
            } catch (e) {
                console.warn(`macos-cc: ${name} not exported: ${e}`);
                exported = null;
            }
        }, null, null);
    return () => {
        dead = true;
        if (exported) {
            try { exported.unexport(); } catch (e) { /* already gone */ }
            exported = null;
        }
        if (id)
            Gio.bus_unown_name(id);
    };
}

/* True while the user holds the mouse on a button of `root`: rebuilding the
 * page right now would destroy the button between press and release, and the
 * click would be lost. */
export function anyPressed(root) {
    if (!alive(root))
        return false;
    if (root instanceof St.Button && root.pressed)
        return true;
    for (const c of root.get_children()) {
        if (anyPressed(c))
            return true;
    }
    return false;
}

/* The open pages of a widget. A page can be on screen in two places at once
 * (the Control Center's detail sheet and the popup of the pinned top-bar
 * button, see pinned.js): every call goes to all of them. */
export class ViewSet {
    constructor() {
        this._set = new Set();
    }

    add(v) {
        this._set.add(v);
    }

    delete(v) {
        this._set.delete(v);
    }

    clear() {
        this._set.clear();
    }

    visible() {
        return [...this._set].some(v => v.visible());
    }

    render(opts) {
        for (const v of [...this._set])
            v.render(opts);
    }

    flash(text) {
        for (const v of [...this._set])
            v.flash?.(text);
    }

    setMode(m) {
        for (const v of [...this._set])
            v.setMode?.(m);
    }
}
