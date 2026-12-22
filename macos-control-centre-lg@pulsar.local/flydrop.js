/* FlyDrop in the Control Center: the tile and its page.
 *
 * It talks to the FlyDrop daemon (pulsaros-flydrop, session bus
 * es.pulsaros.FlyDrop) and replaces the GTK windows of FlyDrop: the send
 * dialog, the incoming-request prompt, the settings window and the received
 * text window. The progress animation of a transfer is NOT here: the daemon
 * keeps launching it.
 *
 * Entry points of other programs (Files' "Share with FlyDrop", `flydrop send`,
 * `flydrop text`, the .desktop launcher, the tray menu) all reach the daemon,
 * and the daemon calls `Open(page, paths, text)` on the bus name this file owns
 * (es.pulsaros.FlyDrop.Shell). While the name has no owner the daemon opens its
 * old GTK dialogs, so nothing breaks without this extension.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {
    _, ngettext, dbusCall, nameHasOwner, subscribe, mkButton, mkLabel, mkCard,
    clearBox, alive, ownShell, anyPressed, mkRefreshButton, ViewSet,
} from './flyCommon.js';
import {pinButton} from './pinned.js';

const BUS = 'es.pulsaros.FlyDrop';
const PATH = '/es/pulsaros/FlyDrop';
const IFACE = 'es.pulsaros.FlyDrop';
const SHELL_BUS = 'es.pulsaros.FlyDrop.Shell';
const SHELL_PATH = '/es/pulsaros/FlyDrop/Shell';

/* The daemon waits 60 s for an answer to a request and then refuses it. */
const REQUEST_TTL_S = 60;

const SHELL_XML = `
<node>
  <interface name="${SHELL_BUS}">
    <method name="Open">
      <arg type="s" direction="in" name="page"/>
      <arg type="as" direction="in" name="paths"/>
      <arg type="s" direction="in" name="text"/>
    </method>
  </interface>
</node>`;

/* LocalSend deviceType -> icon. */
function deviceIcon(dev) {
    const model = String(dev.deviceModel || '').toLowerCase();
    if (/ipad|tablet|tab\b/.test(model))
        return 'computer-apple-ipad-symbolic';
    switch (dev.deviceType) {
    case 'mobile': return 'phone-symbolic';
    case 'web': return 'web-browser-symbolic';
    case 'headless':
    case 'server': return 'network-server-symbolic';
    default: return 'computer-symbolic';
    }
}

/* The xdg-desktop-portal file chooser (a system dialog, not ours). Resolves to
 * an array of local paths, or null when the user cancels. Rejects when the
 * portal cannot be reached. */
function portalChoose({title, directory = false, multiple = true}) {
    return new Promise((resolve, reject) => {
        const conn = Gio.DBus.session;
        const sender = conn.get_unique_name().slice(1).replace(/\./g, '_');
        const token = `flydrop${GLib.random_int_range(1, 0x7fffffff)}`;
        const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
        let sub = 0;
        sub = conn.signal_subscribe('org.freedesktop.portal.Desktop',
            'org.freedesktop.portal.Request', 'Response', reqPath, null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _m, params) => {
                conn.signal_unsubscribe(sub);
                const [code, results] = params.deepUnpack();
                if (code !== 0) {
                    resolve(null);
                    return;
                }
                const uris = results.uris ? results.uris.deepUnpack() : [];
                const paths = uris.map(u => Gio.File.new_for_uri(u).get_path()).filter(Boolean);
                resolve(paths.length ? paths : null);
            });
        const opts = {
            handle_token: new GLib.Variant('s', token),
            multiple: new GLib.Variant('b', !!multiple),
            directory: new GLib.Variant('b', !!directory),
        };
        // No timeout: the dialog is open for as long as the user wants.
        conn.call('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop',
            'org.freedesktop.portal.FileChooser', 'OpenFile',
            new GLib.Variant('(ssa{sv})', ['', title, opts]), null,
            Gio.DBusCallFlags.NONE, -1, null, (c, res) => {
                try {
                    c.call_finish(res);
                } catch (e) {
                    conn.signal_unsubscribe(sub);
                    reject(e);
                }
            });
    });
}

export class FlyDropWidget {
    /* ext: the extension object, H: the helpers of extension.js (setOn...). */
    constructor(ext, H) {
        this._ext = ext;
        this._H = H;
        this._online = false;
        this._cfg = {};
        this._devices = [];
        this._pendingFiles = [];
        this._pendingText = '';
        this._incoming = new Map();       // session id -> {sender, summary, size, timer}
        this._lastText = null;            // {sender, text}
        this._view = new ViewSet();       // the open pages (CC sheet and/or pinned popup)
        this._xfers = new Map();          // session id -> timer: transfers in progress
        this._unsubs = [];
        this._notes = new Map();          // session id -> notification
        this._source = null;
        this._tile = null;
        this._unownShell = null;
        this._refreshTimer = 0;
        this._regrab = null;              // the grab taken back after a file chooser
        this._scan = {since: 0, spin: null};   // the rescan spinner, shared by page rebuilds

        this._unsubs.push(
            subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
                '/org/freedesktop/DBus', (p) => {
                    const [name, , newOwner] = p.deepUnpack();
                    if (name !== BUS)
                        return;
                    this._online = !!newOwner;
                    if (this._online)
                        this._loadAll();
                    else
                        this._reset();
                }),
            subscribe(BUS, IFACE, 'DeviceFound', PATH, () => this._queueDevices()),
            subscribe(BUS, IFACE, 'DeviceLost', PATH, () => this._queueDevices()),
            subscribe(BUS, IFACE, 'IncomingTransferRequest', PATH, (p) => {
                const [sid, sender, summary, size] = p.deepUnpack();
                this._onIncoming(sid, sender, summary, size);
            }),
            subscribe(BUS, IFACE, 'TransferProgress', PATH, (p) => {
                const [sid, progress] = p.deepUnpack();
                this._xferSeen(sid, progress < 1);
            }),
            subscribe(BUS, IFACE, 'TransferCompleted', PATH, (p) => {
                const [sid] = p.deepUnpack();
                this._xferSeen(sid, false);
                this._dropIncoming(sid);
            }),
            subscribe(BUS, IFACE, 'TextReceived', PATH, (p) => {
                const [, sender, text] = p.deepUnpack();
                this._onText(sender, text);
            }),
        );

        // The name the daemon calls to open the page.
        this._unownShell = ownShell(SHELL_BUS, SHELL_PATH, SHELL_XML,
            {Open: (page, paths, text) => this._open(page, paths, text)});

        nameHasOwner(BUS).then((on) => {
            this._online = on;
            if (on)
                this._loadAll();
            this._syncTile();
        });
    }

    destroy() {
        for (const u of this._unsubs)
            u();
        this._unsubs = [];
        this._unownShell?.();
        this._unownShell = null;
        this._dropRegrab();
        if (this._devTimer) {
            GLib.source_remove(this._devTimer);
            this._devTimer = 0;
        }
        if (this._renderTimer) {
            GLib.source_remove(this._renderTimer);
            this._renderTimer = 0;
        }
        if (this._refreshTimer) {
            GLib.source_remove(this._refreshTimer);
            this._refreshTimer = 0;
        }
        for (const r of this._incoming.values())
            r.timer && GLib.source_remove(r.timer);
        this._incoming.clear();
        for (const n of this._notes.values())
            try { n.destroy(); } catch (e) { /* gone */ }
        this._notes.clear();
        try { this._source?.destroy(); } catch (e) { /* gone */ }
        this._source = null;
        for (const t of this._xfers.values())
            GLib.source_remove(t);
        this._xfers.clear();
        this._tile = null;
        this._view.clear();
    }

    /* ---------- the exported object (es.pulsaros.FlyDrop.Shell, see ownShell) ---------- */
    _open(page, paths, text) {
        if (paths?.length)
            this._pendingFiles = paths.slice();
        if (text)
            this._pendingText = text;
        this._showPage(page === 'settings' ? 'settings' : 'main');
    }

    /* Opens the FlyDrop page: the popup of the top-bar button when FlyDrop is
     * pinned there, else the Control Center straight on its page. */
    _showPage(mode = 'main') {
        this._wantMode = mode;
        const pins = this._ext._pins;
        if (pins?.isPinned('flydrop')) {
            pins.open('flydrop', mode);
            return;
        }
        const menu = this._ext._qs?.menu;
        if (!menu)
            return;
        if (menu.isOpen && this._view.visible()) {
            this._view.setMode(mode);
            return;
        }
        // _openPanel defers the page until the menu is on screen.
        this._ext._openPanel('flydrop', this._tile);
        if (!menu.isOpen)
            menu.open(false);
    }

    /* ---------- the tile ---------- */
    attachTile(tile) {
        this._tile = tile;
        this._syncTile();
    }

    onToggle() {
        // The disc is the switch: receiving on / off.
        if (!this._online)
            return;
        this._setConfig('discovery_enabled', !this._receiving());
    }

    _receiving() {
        return this._cfg.discovery_enabled !== false;
    }

    _syncTile() {
        this._ext._pins?.refresh('flydrop');
        const t = this._tile;
        if (!alive(t))
            return;
        let sub;
        if (!this._online)
            sub = _('Not running');
        else if (this._incoming.size > 0)
            sub = _('Waiting for you');
        else if (!this._receiving())
            sub = _('Receiving off');
        else
            sub = this._cfg.alias || _('FlyDrop');
        t._sub.text = sub;
        this._H.setOn(t._bubble, this._online && this._receiving(), t);
    }

    /* ---------- daemon state ---------- */
    _reset() {
        this._cfg = {};
        this._devices = [];
        for (const sid of [...this._incoming.keys()])
            this._dropIncoming(sid);
        this._syncTile();
        this._view?.render();
    }

    _loadAll() {
        this._loadConfig();
        this._loadDevices();
    }

    _loadConfig() {
        return dbusCall(BUS, PATH, IFACE, 'GetConfig').then((v) => {
            const cfg = JSON.parse(v.deepUnpack()[0]);
            const same = JSON.stringify(cfg) === JSON.stringify(this._cfg);
            this._cfg = cfg;
            this._syncTile();
            if (!same)
                this._view?.render({keepSettings: true});
        }).catch(() => {});
    }

    _queueDevices() {
        if (this._devTimer)
            return;
        this._devTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._devTimer = 0;
            this._loadDevices();
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadDevices() {
        return dbusCall(BUS, PATH, IFACE, 'GetDiscoveredDevices').then((v) => {
            const list = JSON.parse(v.deepUnpack()[0]);
            list.sort((a, b) => String(a.alias).localeCompare(String(b.alias)));
            // The same list again (the daemon repeats DeviceFound): leave the
            // page alone, a rebuild under the pointer can eat a click.
            const same = JSON.stringify(list) === JSON.stringify(this._devices);
            this._devices = list;
            if (!same)
                this._view?.render({keepSettings: true});
        }).catch(() => {});
    }

    /* Rescan: ask the daemon for a fresh look at the network, then keep the
     * spinner turning a moment while the answers come in. */
    _rescan() {
        return dbusCall(BUS, PATH, IFACE, 'TriggerScan').catch(() => {})
            .then(() => this._loadDevices())
            .then(() => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500,
                () => { r(); return GLib.SOURCE_REMOVE; })));
    }

    _setConfig(key, value) {
        this._cfg[key] = value;
        this._syncTile();
        return dbusCall(BUS, PATH, IFACE, 'SetConfig',
            new GLib.Variant('(ss)', [key, JSON.stringify(value)])).catch((e) => {
            console.warn(`macos-cc: FlyDrop SetConfig(${key}): ${e}`);
        });
    }

    /* ---------- incoming requests and text ---------- */
    _tray() {
        if (!this._source) {
            this._source = new MessageTray.Source({title: 'FlyDrop', iconName: 'flydrop-symbolic'});
            this._source.connect('destroy', () => {
                this._source = null;
                this._notes.clear();
            });
            Main.messageTray.add(this._source);
        }
        return this._source;
    }

    _onIncoming(sid, sender, summary, size) {
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REQUEST_TTL_S, () => {
            const r = this._incoming.get(sid);
            if (r)
                r.timer = 0;
            this._dropIncoming(sid);
            return GLib.SOURCE_REMOVE;
        });
        this._incoming.set(sid, {sender, summary, size, timer});

        // A banner that cannot be missed, with its own buttons, so the offer
        // is seen when the Control Center is closed.
        try {
            const n = new MessageTray.Notification({
                source: this._tray(),
                title: sender,
                body: _('wants to send you {summary} ({size})')
                    .replace('{summary}', summary).replace('{size}', size),
                urgency: MessageTray.Urgency.CRITICAL,
            });
            n.addAction(_('Accept'), () => this._respond(sid, true));
            n.addAction(_('Decline'), () => this._respond(sid, false));
            n.connect('activated', () => this._showPage('main'));
            this._notes.set(sid, n);
            this._tray().addNotification(n);
        } catch (e) {
            console.warn(`macos-cc: FlyDrop notification: ${e}`);
        }
        this._syncTile();
        this._view?.render();
    }

    _dropIncoming(sid) {
        const r = this._incoming.get(sid);
        if (r?.timer)
            GLib.source_remove(r.timer);
        this._incoming.delete(sid);
        const n = this._notes.get(sid);
        this._notes.delete(sid);
        try { n?.destroy(); } catch (e) { /* gone */ }
        this._syncTile();
        this._view?.render({keepSettings: true});
    }

    _respond(sid, accept) {
        this._dropIncoming(sid);
        return dbusCall(BUS, PATH, IFACE, 'RespondTransfer',
            new GLib.Variant('(sb)', [sid, accept])).catch((e) => {
            console.warn(`macos-cc: FlyDrop RespondTransfer: ${e}`);
        });
    }

    _onText(sender, text) {
        this._lastText = {sender, text};
        try {
            const n = new MessageTray.Notification({
                source: this._tray(),
                title: _('Text from {sender}').replace('{sender}', sender),
                body: text.length > 160 ? `${text.slice(0, 160)}…` : text,
                urgency: MessageTray.Urgency.HIGH,
            });
            n.addAction(_('Copy'), () => this._copy(text));
            n.connect('activated', () => this._showPage('main'));
            this._tray().addNotification(n);
        } catch (e) {
            console.warn(`macos-cc: FlyDrop notification: ${e}`);
        }
        this._view?.render({keepSettings: true});
    }

    _copy(text) {
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
    }

    /* ---------- sending ---------- */
    _targetOf(dev) {
        return dev.fingerprint || dev.ip;
    }

    /* The Control Center is a popup with a modal grab: every click on another
     * window (the portal's file chooser) lands on the grab, which closes the
     * popup and swallows the click, so the chooser could not even be used and
     * the page was gone afterwards. While a chooser is up the stage grab is
     * let go (the popup stays on screen, the chooser gets the mouse and the
     * keyboard) and it is taken again when the chooser is done. */
    /* The popup the page is in right now: the pinned button's, else the CC's. */
    _menu() {
        const pinned = this._ext._pins?.menuOf('flydrop');
        if (pinned?.isOpen)
            return pinned;
        return this._ext._qs?.menu ?? null;
    }

    async _withChooser(fn) {
        const menu = this._menu();
        let suspended = false;
        try {
            const mm = Main.panel.menuManager;
            const g = mm._grab;
            if (menu?.isOpen && mm.activeMenu === menu && g) {
                g.dismiss();            // Main.popModal() later finds it already dismissed: harmless
                suspended = true;
            }
        } catch (e) {
            console.warn(`macos-cc: FlyDrop could not release the grab: ${e}`);
        }
        try {
            return await fn();
        } finally {
            if (suspended)
                this._takeGrabBack(menu);
        }
    }

    _takeGrabBack(menu) {
        try {
            if (!menu?.isOpen || !alive(menu.actor))
                return;
            this._dropRegrab();
            const grab = global.stage.grab(menu.actor);
            global.stage.set_key_focus(menu.actor);
            const id = menu.connect('open-state-changed', (_m, open) => {
                if (open)
                    return;
                menu.disconnect(id);
                try { grab.dismiss(); } catch (e) { /* gone */ }
                if (this._regrab?.grab === grab)
                    this._regrab = null;
            });
            this._regrab = {grab, menu, id};
        } catch (e) {
            console.warn(`macos-cc: FlyDrop could not take the grab back: ${e}`);
        }
    }

    _dropRegrab() {
        const r = this._regrab;
        this._regrab = null;
        if (!r)
            return;
        try { r.menu.disconnect(r.id); } catch (e) { /* gone */ }
        try { r.grab.dismiss(); } catch (e) { /* gone */ }
    }

    async _chooseFiles() {
        let failed = false;
        try {
            const paths = await this._withChooser(
                () => portalChoose({title: _('Choose files to send'), multiple: true}));
            if (paths) {
                this._pendingFiles = paths;
                this._pendingText = '';
            }
        } catch (e) {
            console.warn(`macos-cc: FlyDrop file chooser: ${e}`);
            failed = true;
        }
        // Whatever happened to the popup meanwhile, land on the FlyDrop page
        // with the selection showing.
        this._showPage('main');
        if (failed)
            this._view?.flash(_('The file chooser is not available'));
        return this._pendingFiles;
    }

    async _sendTo(dev) {
        if (!this._pendingFiles.length && !this._pendingText)
            await this._chooseFiles();
        if (!this._pendingFiles.length && !this._pendingText)
            return;
        const target = this._targetOf(dev);
        try {
            if (this._pendingFiles.length) {
                await dbusCall(BUS, PATH, IFACE, 'SendFiles',
                    new GLib.Variant('(ss)', [target, JSON.stringify(this._pendingFiles)]));
            } else {
                await dbusCall(BUS, PATH, IFACE, 'SendText',
                    new GLib.Variant('(ss)', [target, this._pendingText]));
            }
        } catch (e) {
            console.warn(`macos-cc: FlyDrop send: ${e}`);
            this._view?.flash(_('Could not send'));
            return;
        }
        this._pendingFiles = [];
        this._pendingText = '';
        // The daemon shows the progress animation; get out of its way.
        this._menu()?.close();
    }

    _useClipboard() {
        St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, text) => {
            if (!text) {
                this._view?.flash(_('Clipboard is empty'));
                return;
            }
            this._pendingText = text;
            this._pendingFiles = [];
            this._view?.render();
        });
    }

    async _chooseFolder() {
        let failed = false;
        try {
            const paths = await this._withChooser(
                () => portalChoose({title: _('Save destination'), directory: true, multiple: false}));
            if (paths)
                await this._setConfig('download_dir', paths[0]);
        } catch (e) {
            console.warn(`macos-cc: FlyDrop folder chooser: ${e}`);
            failed = true;
        }
        this._showPage('settings');
        if (failed)
            this._view?.flash(_('The file chooser is not available'));
    }

    _startDaemon() {
        try {
            Gio.Subprocess.new(['flydrop-daemon'], Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.warn(`macos-cc: cannot start flydrop-daemon: ${e}`);
        }
    }

    /* ---------- the page ---------- */
    /* Called by pannelli.js when the tile's sheet opens. `ctx` has the sheet's
     * own row builders, so the page looks like the Wi-Fi and Bluetooth ones. */
    buildPage(ctx) {
        const self = this;
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        let renderTimer = 0;
        ctx.box.add_child(box);
        let mode = this._wantMode ?? 'main';
        this._wantMode = 'main';
        let note = '';
        let noteTimer = 0;
        let aliasTimer = 0;

        const view = {
            visible() {
                return alive(box) && box.mapped;
            },
            setMode(m) {
                mode = m;
                note = '';
                view.render();
            },
            flash(text) {
                note = text;
                if (noteTimer)
                    GLib.source_remove(noteTimer);
                noteTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                    noteTimer = 0;
                    note = '';
                    view.render();
                    return GLib.SOURCE_REMOVE;
                });
                view.render();
            },
            render(opts = {}) {
                if (!alive(box))
                    return;
                // Do not rebuild under the fingers while the name is typed.
                if (mode === 'settings' && opts.keepSettings)
                    return;
                // Never rebuild between the press and the release of a click.
                if (anyPressed(box)) {
                    if (!renderTimer)
                        renderTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                            renderTimer = 0;
                            view.render(opts);
                            return GLib.SOURCE_REMOVE;
                        });
                    return;
                }
                clearBox(box);
                if (mode === 'settings')
                    renderSettings();
                else
                    renderMain();
            },
        };

        const row = (iconName, label, right, chip, onClick) => {
            const b = new St.Button({style_class: 'mac-panel-item', x_expand: true,
                can_focus: true, child: ctx.mkRow(iconName, label, right, chip)});
            b.connect('clicked', onClick);
            return b;
        };

        const renderMain = () => {
            box.add_child(ctx.backRow());
            const sw = ctx.mkSwitch(self._online && self._receiving(), (on) => {
                if (on !== self._receiving())
                    self._setConfig('discovery_enabled', on);
            });
            const rescan = self._online ? mkRefreshButton(() => self._rescan(), {
                minMs: 1200, state: self._scan, onDone: () => view.render({keepSettings: true}),
            }) : null;
            box.add_child(ctx.headerRow(_('FlyDrop'), self._online ? sw : null, pinButton(self._ext, 'flydrop', rescan, ctx)));

            if (!self._online) {
                box.add_child(ctx.infoRow(_('The FlyDrop service is not running.')));
                box.add_child(mkButton(_('Start FlyDrop'), () => self._startDaemon(), 'primary'));
                return;
            }
            box.add_child(mkLabel(self._receiving()
                ? _('Visible as {name}').replace('{name}', self._cfg.alias ?? '')
                : _('Receiving off'), 'mac-fly-status'));
            if (note)
                box.add_child(mkLabel(note, 'mac-fly-note'));

            // Incoming requests, inline.
            for (const [sid, r] of self._incoming) {
                const card = mkCard();
                card.add_child(mkLabel(r.sender, 'mac-fly-card-title'));
                card.add_child(mkLabel(`${r.summary} · ${r.size}`, 'mac-fly-card-sub'));
                const btns = new St.BoxLayout({style_class: 'mac-fly-btns', x_expand: true});
                btns.add_child(mkButton(_('Decline'), () => self._respond(sid, false)));
                btns.add_child(mkButton(_('Accept'), () => self._respond(sid, true), 'primary'));
                card.add_child(btns);
                box.add_child(card);
            }

            // TOP: what to send. The two ways to pick it, then what is picked.
            box.add_child(ctx.section(_('Send')));
            box.add_child(row('document-send-symbolic', _('Send Files…'), null, 'mac-chip-blue',
                () => self._chooseFiles()));
            box.add_child(row('edit-paste-symbolic', _('Send Text or Clipboard'), null, 'mac-chip-green',
                () => self._useClipboard()));
            if (self._pendingFiles.length || self._pendingText) {
                const card = mkCard();
                const n = self._pendingFiles.length;
                const msg = n
                    ? ngettext('{count} file ready. Choose a device.', '{count} files ready. Choose a device.', n)
                        .replace('{count}', n)
                    : ngettext('Text ready ({count} character). Choose a device.',
                        'Text ready ({count} characters). Choose a device.', self._pendingText.length)
                        .replace('{count}', self._pendingText.length);
                card.add_child(mkLabel(msg, 'mac-fly-card-title', 2));
                if (n) {
                    const names = self._pendingFiles.slice(0, 3).map(f => GLib.path_get_basename(f)).join(', ');
                    card.add_child(mkLabel(n > 3 ? `${names}…` : names, 'mac-fly-card-sub', 2));
                }
                card.add_child(mkButton(_('Clear'), () => {
                    self._pendingFiles = [];
                    self._pendingText = '';
                    view.render();
                }));
                box.add_child(card);
            }

            // BELOW: who to send it to (tap a device).
            box.add_child(ctx.section(_('Nearby Devices')));
            const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            if (!self._devices.length) {
                list.add_child(ctx.infoRow(_('No devices found nearby')));
                list.add_child(ctx.infoRow(_('Scanning local network...')));
            }
            for (const dev of self._devices) {
                list.add_child(row(deviceIcon(dev), dev.alias || _('Device'),
                    dev.deviceModel || '', 'mac-chip-blue', () => self._sendTo(dev)));
            }
            box.add_child(ctx.scrollList(list));

            if (self._lastText) {
                box.add_child(ctx.section(_('Text from {sender}').replace('{sender}', self._lastText.sender)));
                const card = mkCard();
                card.add_child(mkLabel(self._lastText.text.slice(0, 400), 'mac-fly-card-sub', 4));
                card.add_child(mkButton(_('Copy'), () => {
                    self._copy(self._lastText.text);
                    view.flash(_('Copied'));
                }));
                box.add_child(card);
            }

            box.add_child(ctx.sep());
            box.add_child(row('emblem-system-symbolic', _('Settings...'), null, 'mac-chip-gray',
                () => view.setMode('settings')));
        };

        /* The settings of settings_dialog.py, with the same keys and rules:
         * alias (applied as it is typed, never empty), auto_accept, auto_open,
         * download_dir. They go through the daemon's SetConfig. */
        const renderSettings = () => {
            const back = new St.Button({style_class: 'mac-panel-back mac-panel-item', x_expand: true,
                child: ctx.mkRow('go-previous-symbolic', _('FlyDrop'))});
            back.connect('clicked', () => view.setMode('main'));
            box.add_child(back);
            box.add_child(ctx.headerRow(_('FlyDrop Settings'), null));
            box.add_child(ctx.section(_('General')));

            const entry = new St.Entry({
                style_class: 'mac-fly-entry', x_expand: true, can_focus: true,
                text: self._cfg.alias ?? '', hint_text: _('Device Name'),
            });
            entry.clutter_text.connect('text-changed', () => {
                if (aliasTimer)
                    GLib.source_remove(aliasTimer);
                aliasTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                    aliasTimer = 0;
                    const text = entry.get_text().trim();
                    if (text && text !== self._cfg.alias)
                        self._setConfig('alias', text);
                    return GLib.SOURCE_REMOVE;
                });
            });
            box.add_child(mkLabel(_('Device Name'), 'mac-fly-status'));
            box.add_child(entry);

            box.add_child(ctx.section(_('Receiving')));
            const sw = (key, def, label, sub) => {
                const s = ctx.mkSwitch(self._cfg[key] ?? def, (on) => {
                    if (on !== (self._cfg[key] ?? def))
                        self._setConfig(key, on);
                });
                const r = ctx.mkRow(null, label, s, null);
                const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
                    style_class: 'mac-panel-item'});
                col.add_child(r);
                col.add_child(mkLabel(sub, 'mac-fly-hint', 2));
                return col;
            };
            box.add_child(sw('auto_accept', false, _('Receive automatically'),
                _('Accept incoming files without asking for confirmation')));
            box.add_child(sw('auto_open', true, _('Open automatically'),
                _('Open received files once the transfer finishes')));

            const dir = self._cfg.download_dir ?? '';
            box.add_child(mkLabel(_('Save destination'), 'mac-fly-status'));
            box.add_child(row('folder-symbolic', GLib.path_get_basename(dir) || dir, _('Change...'),
                'mac-chip-blue', () => self._chooseFolder()));
            box.add_child(mkLabel(dir, 'mac-fly-hint'));
            box.add_child(ctx.sep());
            box.add_child(row('folder-download-symbolic', _('Open Downloads'), null, 'mac-chip-gray', () => {
                dbusCall(BUS, PATH, IFACE, 'OpenDownloadsFolder').catch(() => {});
                self._menu()?.close();
            }));
        };

        box.connect('destroy', () => {
            self._view.delete(view);
            if (renderTimer) {
                GLib.source_remove(renderTimer);
                renderTimer = 0;
            }
            if (noteTimer)
                GLib.source_remove(noteTimer);
            if (aliasTimer)
                GLib.source_remove(aliasTimer);
        });
        this._view.add(view);
        view.render();
        // A fresh look at the network each time the page opens.
        if (this._online) {
            dbusCall(BUS, PATH, IFACE, 'TriggerScan').catch(() => {});
            this._loadAll();
        }
    }
}
