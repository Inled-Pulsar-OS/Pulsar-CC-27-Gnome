/* FlyPlay in the Control Center: cast the screen to a Chromecast.
 *
 * The backend is the pulsaros-flyplay package (session bus org.pulsaros.FlyPlay,
 * D-Bus activatable). This file is only the tile and its page. It must work
 * when the backend is not installed: the name then cannot be activated and the
 * widget says so, it never throws.
 *
 * Contract used: ListDevices() -> aa{sv} (id, name, model, host, port),
 * Rescan(), Start(id), Stop(); properties State (idle | connecting | casting |
 * error), CurrentDevice, Message; signals DevicesChanged(),
 * StateChanged(state, deviceId, message).
 */
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {
    _, dbusCall, dbusPropGet, nameHasOwner, nameActivatable, subscribe, mkButton, mkLabel,
    clearBox, alive, ownShell, anyPressed, mkRefreshButton, ViewSet,
} from './flyCommon.js';
import {pinButton} from './pinned.js';

const BUS = 'org.pulsaros.FlyPlay';
const PATH = '/org/pulsaros/FlyPlay';
const IFACE = 'org.pulsaros.FlyPlay';

/* The name the Settings app (and anyone else) calls to open this page. */
const SHELL_BUS = 'org.pulsaros.FlyPlay.Shell';
const SHELL_PATH = '/org/pulsaros/FlyPlay/Shell';
const SHELL_XML = `
<node>
  <interface name="${SHELL_BUS}">
    <method name="Open"/>
  </interface>
</node>`;

/* D-Bus errors that mean "there is no such service" (not installed, or it
 * died on start), as opposed to a failing call to a service that is there. */
function isMissing(e) {
    const m = String(e?.message ?? e);
    return /ServiceUnknown|NameHasNoOwner|Could not activate|not provided by any|Failed to execute|ChildExited|Timeout/i.test(m);
}

export class FlyPlayWidget {
    constructor(ext, H) {
        this._ext = ext;
        this._H = H;
        this._tile = null;
        this._view = new ViewSet();
        this._available = null;           // null = not known yet, true / false
        this._state = 'idle';
        this._device = '';
        this._message = '';
        this._devices = [];
        this._lastId = '';                // for the disc: start again where we were
        this._scan = {since: 0, spin: null};   // the rescan spinner, shared by page rebuilds
        this._unownShell = ownShell(SHELL_BUS, SHELL_PATH, SHELL_XML, {Open: () => this._showPage()});
        this._unsubs = [
            subscribe(BUS, IFACE, 'StateChanged', PATH, (p) => {
                const [state, dev, msg] = p.deepUnpack();
                this._setState(state, dev, msg);
            }),
            subscribe(BUS, IFACE, 'DevicesChanged', PATH, () => this._loadDevices()),
            subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
                '/org/freedesktop/DBus', (p) => {
                    const [name, , newOwner] = p.deepUnpack();
                    if (name !== BUS)
                        return;
                    if (!newOwner) {
                        // The backend went away: whatever it was doing is over.
                        this._setState('idle', '', '');
                    }
                }),
        ];
        // Without activating the service: installed (activatable) or running?
        Promise.all([nameHasOwner(BUS), nameActivatable(BUS)]).then(([on, act]) => {
            this._available = on || act;
            if (on)
                this._readState();
            this._syncTile();
        });
    }

    destroy() {
        for (const u of this._unsubs)
            u();
        this._unsubs = [];
        this._unownShell?.();
        this._unownShell = null;
        if (this._renderTimer) {
            GLib.source_remove(this._renderTimer);
            this._renderTimer = 0;
        }
        this._tile = null;
        this._view.clear();
    }

    attachTile(tile) {
        this._tile = tile;
        this._syncTile();
    }

    _setState(state, dev, msg) {
        this._state = state || 'idle';
        this._device = dev || '';
        this._message = msg || '';
        if (this._device)
            this._lastId = this._device;
        this._syncTile();
        this._view?.render();
    }

    _readState() {
        return Promise.all([
            dbusPropGet(BUS, PATH, IFACE, 'State'),
            dbusPropGet(BUS, PATH, IFACE, 'CurrentDevice'),
            dbusPropGet(BUS, PATH, IFACE, 'Message'),
        ]).then(([s, d, m]) => this._setState(s, d, m)).catch(() => {});
    }

    _deviceName(id) {
        return this._devices.find(d => d.id === id)?.name || id;
    }

    _busy() {
        return this._state === 'casting' || this._state === 'connecting';
    }

    isActive() {
        return this._busy();
    }

    _syncTile() {
        this._ext._pins?.refresh('flyplay');
        const t = this._tile;
        if (!alive(t))
            return;
        let sub;
        if (this._available === false)
            sub = _('Not installed');
        else if (this._state === 'connecting')
            sub = _('Connecting…');
        else if (this._state === 'casting')
            sub = this._deviceName(this._device) || _('Casting');
        else if (this._state === 'error')
            sub = _('Error');
        else
            sub = _('Not connected');
        t._sub.text = sub;
        this._H.setOn(t._bubble, this._busy(), t);
    }

    /* The disc: stop when casting, else start on the last device, else open
     * the page to choose one. */
    onToggle() {
        if (this._available === false)
            return this._ext._openPanel('flyplay', this._tile);
        if (this._busy())
            return this.stop();
        if (this._lastId)
            return this.start(this._lastId);
        return this._ext._openPanel('flyplay', this._tile);
    }

    /* Opens the FlyPlay page (what the Settings app asks for through
     * org.pulsaros.FlyPlay.Shell.Open): the popup of the top-bar button when
     * FlyPlay is pinned there, else the Control Center on its page. */
    _showPage() {
        const pins = this._ext._pins;
        if (pins?.isPinned('flyplay')) {
            pins.open('flyplay');
            return;
        }
        const menu = this._ext._qs?.menu;
        if (!menu)
            return;
        if (menu.isOpen && this._view.visible())
            return;                      // already there: do not toggle it shut
        // _openPanel defers the page until the menu is on screen.
        this._ext._openPanel('flyplay', this._tile);
        if (!menu.isOpen)
            menu.open(false);
    }

    /* Rescan: the backend answers at once, the devices trickle in afterwards, so
     * the spinner runs a little past the call. */
    _rescan() {
        return this._call('Rescan').then(() => this._loadDevices())
            .then(() => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => { r(); return GLib.SOURCE_REMOVE; })))
            .catch(() => {});
    }

    /* ---------- backend calls ---------- */
    _call(method, params = null) {
        return dbusCall(BUS, PATH, IFACE, method, params, 20000).then((v) => {
            if (this._available !== true) {
                this._available = true;
                this._syncTile();
            }
            return v;
        }).catch((e) => {
            if (isMissing(e)) {
                this._available = false;
                this._syncTile();
            } else {
                console.warn(`macos-cc: FlyPlay ${method}: ${e}`);
            }
            this._view?.render();
            throw e;
        });
    }

    start(id) {
        this._lastId = id;
        this._setState('connecting', id, '');
        return this._call('Start', new GLib.Variant('(s)', [id])).catch(() => {
            this._setState('error', id, this._available === false ? '' : _('Could not start casting'));
        });
    }

    stop() {
        return this._call('Stop').catch(() => {});
    }

    _loadDevices() {
        return this._call('ListDevices').then((v) => {
            const arr = v.deepUnpack()[0];
            this._devices = arr.map((d) => {
                const o = {};
                for (const k of ['id', 'name', 'model', 'host'])
                    o[k] = d[k]?.deepUnpack?.() ?? d[k] ?? '';
                o.port = d.port?.deepUnpack?.() ?? d.port ?? 0;
                return o;
            });
            this._syncTile();
            this._view?.render();
        }).catch(() => {});
    }

    /* ---------- the page ---------- */
    buildPage(ctx) {
        const self = this;
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        let renderTimer = 0;
        ctx.box.add_child(box);

        const view = {
            visible() {
                return alive(box) && box.mapped;
            },
            render() {
                if (!alive(box))
                    return;
                // Never rebuild between the press and the release of a click.
                if (anyPressed(box)) {
                    if (!renderTimer)
                        renderTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                            renderTimer = 0;
                            view.render();
                            return GLib.SOURCE_REMOVE;
                        });
                    return;
                }
                clearBox(box);
                box.add_child(ctx.backRow());
                const rescan = mkRefreshButton(() => self._rescan(), {
                    minMs: 1200, state: self._scan, onDone: () => view.render(),
                });
                box.add_child(ctx.headerRow(_('FlyPlay'), null, pinButton(self._ext, 'flyplay', rescan, ctx)));

                if (self._available === false) {
                    box.add_child(ctx.infoRow(_('FlyPlay is not installed')));
                    return;
                }
                if (self._state === 'error' && self._message)
                    box.add_child(mkLabel(self._message, 'mac-fly-error', 2));
                else if (self._state === 'connecting')
                    box.add_child(mkLabel(_('Connecting…'), 'mac-fly-status'));
                else if (self._state === 'casting')
                    box.add_child(mkLabel(_('Casting to {name}').replace('{name}', self._deviceName(self._device)),
                        'mac-fly-status'));

                box.add_child(ctx.section(_('Devices')));
                const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                if (!self._devices.length)
                    list.add_child(ctx.infoRow(_('No devices found nearby')));
                for (const dev of self._devices) {
                    const mine = dev.id === self._device;
                    let right = null;
                    if (mine && self._state === 'casting')
                        right = _('Casting');
                    else if (mine && self._state === 'connecting')
                        right = _('Connecting…');
                    const b = new St.Button({style_class: 'mac-panel-item', x_expand: true, can_focus: true,
                        child: ctx.mkRow('video-display-symbolic', dev.name || dev.id, right,
                            mine && self._busy() ? 'mac-chip-blue' : 'mac-chip-gray')});
                    b.connect('clicked', () => {
                        if (mine && self._busy())
                            self.stop();
                        else
                            self.start(dev.id);
                    });
                    list.add_child(b);
                }
                box.add_child(ctx.scrollList(list));

                box.add_child(ctx.sep());
                if (self._busy())
                    box.add_child(mkButton(_('Stop Casting'), () => self.stop(), 'primary'));
            },
        };

        box.connect('destroy', () => {
            self._view.delete(view);
            if (renderTimer) {
                GLib.source_remove(renderTimer);
                renderTimer = 0;
            }
        });
        this._view.add(view);
        view.render();
        // Opening the page is what may start the (D-Bus activated) backend.
        this._readState().then(() => this._loadDevices()).catch(() => {});
        this._call('Rescan').catch(() => {});
    }
}
