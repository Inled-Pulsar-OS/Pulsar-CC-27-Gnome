/* Small pieces shared by the FlyDrop and FlyPlay widgets of the Control Center.
 *
 * Strings: both widgets use the gettext domain of the FlyDrop package
 * ("flydrop", catalogues in /usr/share/locale), not the STRINGS table of
 * extension.js. English is the msgid; a missing catalogue shows English. */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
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

export function alive(actor) {
    if (!actor)
        return false;
    const d = actor.is_destroyed;
    return !(typeof d === 'function' ? d.call(actor) : d === true);
}
