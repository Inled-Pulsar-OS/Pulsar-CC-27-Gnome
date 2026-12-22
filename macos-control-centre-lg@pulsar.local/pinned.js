/* FlyDrop and FlyPlay as icons of their own in the top bar ("Show in Menu Bar").
 *
 * Like macOS lets you drag a Control Center module to the menu bar: when a
 * module is pinned, a panel button (icon + a dot while something is going on)
 * sits left of the Control Center button, and its popup holds the very same
 * page the Control Center shows for that module. There is ONE page
 * implementation (buildPage of flydrop.js / flyplay.js); the host only supplies
 * the row builders (pannelli.js buildHostedPage).
 *
 * What is pinned is kept in two boolean keys of this extension's own schema
 * (schemas/cc-layout.gschema.xml: pinned-flydrop, pinned-flyplay), NOT in the
 * layout JSON: a layout migration, reset or "remove the tile" never unpins.
 * Without the keys (an old compiled schema) the pin controls are not offered.
 *
 * Clicking the icon (any mouse button: PanelMenu.Button toggles on every
 * press) opens the popup. D-Bus Open() of FlyDrop / FlyPlay opens the popup
 * when the module is pinned and the Control Center page otherwise. The popup
 * is a normal status-area menu, so Liquid Glass dresses it like the other
 * top-bar popups (its "extra menus" setting).
 */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {_, alive} from './flyCommon.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.macos-control-centre-lg.layout';

/* order = left to right in the bar */
const DEFS = {
    flydrop: {key: 'pinned-flydrop', role: 'pulsar-cc-flydrop', icon: 'flydrop-symbolic',
        title: 'FlyDrop', widget: '_flyDrop'},
    flyplay: {key: 'pinned-flyplay', role: 'pulsar-cc-flyplay', icon: 'flyplay-symbolic',
        title: 'FlyPlay', widget: '_flyPlay'},
    // Built-in pages: kept in the `pinned-modules` list, the icon is a theme one.
    wifi: {list: true, role: 'pulsar-cc-wifi', iconName: 'network-wireless-symbolic', title: 'Wi-Fi'},
    bluetooth: {list: true, role: 'pulsar-cc-bluetooth', iconName: 'bluetooth-active-symbolic', title: 'Bluetooth'},
    ethernet: {list: true, role: 'pulsar-cc-ethernet', iconName: 'network-wired-symbolic', title: 'Ethernet'},
};
const LIST_KEY = 'pinned-modules';
/* Controls that pulsar-menu-bar builds (its `bar-controls` list in the
 * liquidglass-widgets schema): the pin control of their pages writes there. */
const BAR_IDS = ['sound', 'mic', 'display', 'dark', 'night', 'focus'];
const BAR_SCHEMA = 'org.gnome.shell.extensions.liquidglass-widgets';
const BAR_KEY = 'bar-controls';

/* The popup of a hosted page has no frame of its own: the glass is the popup's
 * (rounded like the Control Center sheet), the page inside is transparent.
 * Shared with pulsar-menu-bar, which hosts the sound page the same way. */
export function hostFrame(menu, on) {
    if (on) {
        menu.box.add_style_class_name('mac-hosted-page');
        menu.box.set_style('padding: 0; margin: 0; width: auto; min-width: 0;');
        menu.actor.set_style('min-width: 0; width: auto;');
    } else {
        menu.box.remove_style_class_name('mac-hosted-page');
        menu.box.set_style(null);
        menu.actor.set_style(null);
    }
    menu._pulsarGlassExpand = on ? 0 : undefined;
    menu._pulsarNoMorph = on;
    menu._pulsarGlassRadius = on ? 32.5 : undefined;
}

const PinButton = GObject.registerClass(
class PinButton extends PanelMenu.Button {
    _init(mgr, id) {
        super._init(0.5, DEFS[id].title);
        this._mgr = mgr;
        this._id = id;
        this._content = null;
        this._emptyTimer = 0;

        const ext = mgr.ext;
        const def = DEFS[id];
        const iconProps = def.iconName ? {icon_name: def.iconName}
            : {gicon: new Gio.FileIcon({file: Gio.File.new_for_path(`${ext.path}/icons/${def.icon}.svg`)})};
        this._icon = new St.Icon({
            ...iconProps,
            style_class: 'system-status-icon mac-pin-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dot = new St.Widget({style_class: 'mac-pin-dot', visible: false,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START});
        const holder = new St.Widget({layout_manager: new Clutter.BinLayout(), y_align: Clutter.ActorAlign.CENTER});
        holder.add_child(this._icon);
        holder.add_child(this._dot);
        this.add_child(holder);

        this.menu.actor.add_style_class_name('mac-pin-menu');
        this.menu.box.add_style_class_name('mac-pin-menu-box');
        hostFrame(this.menu, true);
        // A popup with no item does not open at all: the page lives inside one
        // inert item (not reactive, no padding), built when the popup opens.
        this._item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, activate: false});
        this._item.add_style_class_name('mac-pin-item');
        this.menu.addMenuItem(this._item);
        this.menu.connect('open-state-changed', (_m, open) => open ? this._fill() : this._scheduleEmpty());
    }

    setActive(on) {
        if (this._dot)
            this._dot.visible = !!on;
    }

    /* The page is built when the popup opens and dropped shortly after it
     * closes (not at once: a click that closes the popup is still running). */
    _fill() {
        if (this._emptyTimer) {
            GLib.source_remove(this._emptyTimer);
            this._emptyTimer = 0;
        }
        if (this._content && alive(this._content))
            return;
        const ext = this._mgr.ext;
        // The very container the Control Center sheet uses (mac-cc-detail): same
        // width, padding, spacing and colours, so every row looks as it does there.
        const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            style_class: 'mac-cc-detail mac-pin-page', x_expand: true});
        // Same box as the Control Center's sheet: 318 wide, its page 265 wide
        // inside (12 + 13 / 12 + 15 of padding: the sheet's own and the scroll
        // wrapper's). Without it the popup came out 342 wide.
        content.set_style('width: 265px; padding: 12px 25px 12px 28px;');
        try {
            if (ext._panel?.has_style_class_name('mac-light'))
                content.add_style_class_name('mac-light');
        } catch (e) { /* no panel yet */ }
        this._item.add_child(content);
        this._content = content;
        const host = {close: () => this.menu.close(), menu: this.menu, standalone: true};
        let ok = false;
        try {
            ok = ext._pan?.buildHostedPage(this._id, content, host);
        } catch (e) {
            console.warn(`macos-cc: pinned ${this._id} page: ${e}`);
        }
        if (!ok)
            content.add_child(new St.Label({text: _('Not available'), style_class: 'mac-panel-info'}));
    }

    _scheduleEmpty() {
        if (this._emptyTimer)
            GLib.source_remove(this._emptyTimer);
        this._emptyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._emptyTimer = 0;
            this._empty();
            return GLib.SOURCE_REMOVE;
        });
    }

    _empty() {
        const c = this._content;
        this._content = null;
        if (c && alive(c))
            c.destroy();
    }

    vfunc_destroy() {
        if (this._emptyTimer) {
            GLib.source_remove(this._emptyTimer);
            this._emptyTimer = 0;
        }
        this._content = null;
        super.vfunc_destroy();
    }
});

export class PinManager {
    constructor(ext) {
        this.ext = ext;
        this._buttons = new Map();
        this._listeners = new Set();
        this._dead = false;
        this._settings = null;
        try {
            const src = Gio.SettingsSchemaSource.new_from_directory(`${ext.path}/schemas`,
                Gio.SettingsSchemaSource.get_default(), false);
            const schema = src.lookup(SCHEMA_ID, true);
            if (schema && Object.values(DEFS).every(d => d.list ? schema.has_key(LIST_KEY) : schema.has_key(d.key)))
                this._settings = new Gio.Settings({settings_schema: schema});
        } catch (e) {
            console.warn(`macos-cc: pin settings unavailable: ${e}`);
        }
        if (this._settings) {
            this._sid = this._settings.connect('changed', (_s, key) => {
                if (key === LIST_KEY || Object.values(DEFS).some(d => d.key === key))
                    this._sync();
            });
        }
        // pulsar-menu-bar's list: only to keep the pin controls in step.
        try {
            const bs = Gio.SettingsSchemaSource.get_default()?.lookup(BAR_SCHEMA, true);
            if (bs?.has_key(BAR_KEY)) {
                this._bar = new Gio.Settings({settings_schema: bs});
                this._barSid = this._bar.connect(`changed::${BAR_KEY}`, () => {
                    for (const cb of [...this._listeners]) cb();
                });
            }
        } catch (e) { this._bar = null; }
        this._sync();
    }

    get available() {
        return !!this._settings;
    }

    /* Can this module be pinned? Own pages (FlyDrop, FlyPlay, Wi-Fi, ...) and
     * the controls pulsar-menu-bar knows (sound, display, ...). */
    has(id) {
        return (id in DEFS && !!this._settings) || (BAR_IDS.includes(id) && !!this._bar);
    }

    isPinned(id) {
        try {
            if (!(id in DEFS))
                return !!this._bar?.get_strv(BAR_KEY).includes(id);
            const d = DEFS[id];
            return d.list ? this._settings.get_strv(LIST_KEY).includes(id) : !!this._settings.get_boolean(d.key);
        } catch (e) { return false; }
    }

    set(id, on) {
        try {
            if (!(id in DEFS)) {
                const cur = this._bar.get_strv(BAR_KEY).filter(x => x !== id);
                this._bar.set_strv(BAR_KEY, on ? [...cur, id] : cur);
                return;
            }
            const d = DEFS[id];
            if (d.list) {
                const cur = this._settings.get_strv(LIST_KEY).filter(x => x !== id);
                this._settings.set_strv(LIST_KEY, on ? [...cur, id] : cur);
            } else {
                this._settings.set_boolean(d.key, !!on);
            }
        } catch (e) {
            console.warn(`macos-cc: cannot pin ${id}: ${e}`);
        }
    }

    /* For the pin buttons inside the pages: called after every change. */
    onChange(cb) {
        this._listeners.add(cb);
        return () => this._listeners.delete(cb);
    }

    menuOf(id) {
        return this._buttons.get(id)?.menu ?? null;
    }

    /* Opens the popup of a pinned module (`mode` is for FlyDrop: 'main' or
     * 'settings', read by its buildPage through _wantMode). */
    open(id, mode) {
        const b = this._buttons.get(id);
        if (!b)
            return false;
        const w = DEFS[id].widget ? this.ext[DEFS[id].widget] : null;
        if (b.menu.isOpen) {
            w?._view?.setMode?.(mode ?? 'main');
            return true;
        }
        if (mode && w)
            w._wantMode = mode;
        b.menu.open();
        return true;
    }

    /* The module's state changed: light or put out the dot. */
    refresh(id) {
        const b = this._buttons.get(id);
        if (!b)
            return;
        let on = false;
        try { on = !!this.ext[DEFS[id].widget ?? '']?.isActive?.(); } catch (e) { /* not ready */ }
        b.setActive(on);
    }

    _sync() {
        if (this._dead)
            return;
        for (const id of Object.keys(DEFS)) {
            const want = this.isPinned(id);
            if (want && !this._buttons.has(id))
                this._pin(id);
            else if (!want && this._buttons.has(id))
                this._unpin(id);
        }
        this._place();
        for (const cb of [...this._listeners])
            cb();
    }

    _pin(id) {
        const b = new PinButton(this, id);
        this._buttons.set(id, b);
        const d = DEFS[id];
        // The role is unique per module: addToStatusArea refuses a second one.
        Main.panel.addToStatusArea(d.role, b, 0, 'right');
        this.refresh(id);
    }

    _unpin(id) {
        const b = this._buttons.get(id);
        this._buttons.delete(id);
        if (!b)
            return;
        // Taken out of the bar after the popup has closed (the unpin may come
        // from a click inside that very popup).
        const kill = () => {
            try { b.destroy(); } catch (e) { /* gone */ }
        };
        if (b.menu?.isOpen) {
            b.menu.close();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => { kill(); return GLib.SOURCE_REMOVE; });
        } else {
            kill();
        }
    }

    /* Right before the Control Center button, FlyDrop then FlyPlay. */
    _place() {
        const qs = Main.panel.statusArea?.quickSettings;
        const box = Main.panel._rightBox;
        if (!qs?.container || !box || qs.container.get_parent() !== box)
            return;
        for (const id of Object.keys(DEFS)) {
            const b = this._buttons.get(id);
            if (b?.container?.get_parent() === box)
                box.set_child_below_sibling(b.container, qs.container);
        }
    }

    destroy() {
        this._dead = true;
        if (this._settings && this._sid)
            this._settings.disconnect(this._sid);
        this._sid = 0;
        if (this._bar && this._barSid)
            this._bar.disconnect(this._barSid);
        this._bar = null;
        this._settings = null;
        this._listeners.clear();
        for (const b of this._buttons.values()) {
            try { b.destroy(); } catch (e) { /* gone */ }
        }
        this._buttons.clear();
    }
}

/* The pin control for a page header: [extra] [pin]. `extra` (the rescan
 * button, or null) is kept as it is. Returns `extra` unchanged when pinning is
 * not available. */
export function pinButton(ext, id, extra = null) {
    const pins = ext._pins;
    if (!pins?.has(id))
        return extra;
    const row = new St.BoxLayout({style_class: 'mac-pin-extra', y_align: Clutter.ActorAlign.CENTER});
    if (extra)
        row.add_child(extra);
    const icon = new St.Icon({icon_name: 'view-pin-symbolic', style_class: 'mac-refresh-icon mac-pin-icon-btn'});
    const btn = new St.Button({style_class: 'mac-refresh-btn mac-pin-btn', can_focus: true, reactive: true,
        toggle_mode: false, child: icon, y_align: Clutter.ActorAlign.CENTER,
        accessible_name: _('Show in Menu Bar')});
    const sync = () => {
        if (pins.isPinned(id))
            btn.add_style_class_name('mac-pin-on');
        else
            btn.remove_style_class_name('mac-pin-on');
    };
    sync();
    btn.connect('clicked', () => pins.set(id, !pins.isPinned(id)));
    const off = pins.onChange(() => { if (alive(btn)) sync(); });
    btn.connect('destroy', off);
    row.add_child(btn);
    return row;
}
