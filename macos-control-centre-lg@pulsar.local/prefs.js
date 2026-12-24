import Gio from 'gi://Gio';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.macos-control-centre-lg.layout';

export default class MacControlCentrePreferences extends ExtensionPreferences {
    _settings() {
        try {
            const dir = this.dir.get_child('schemas').get_path();
            const src = Gio.SettingsSchemaSource.new_from_directory(
                dir, Gio.SettingsSchemaSource.get_default(), false);
            const schema = src && src.lookup(SCHEMA_ID, true);
            if (schema)
                return new Gio.Settings({settings_schema: schema});
        } catch (e) {
            log(`macos-cc prefs: ${e}`);
        }
        return this.getSettings();
    }

    fillPreferencesWindow(window) {
        const settings = this._settings();
        window.search_enabled = false;

        const page = new Adw.PreferencesPage({title: 'Pulsar CC', icon_name: 'preferences-system-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: 'Aspetto',
            description: 'Il cambio di grafica ricarica il Centro di Controllo.',
        });
        page.add(group);

        const styleRow = new Adw.ComboRow({
            title: 'Grafica',
            model: Gtk.StringList.new(['PulsarOS', 'Mac']),
        });
        styleRow.selected = settings.get_string('style') === 'mac' ? 1 : 0;
        styleRow.connect('notify::selected', () => {
            const v = styleRow.selected === 1 ? 'mac' : 'pulsar';
            if (settings.get_string('style') !== v)
                settings.set_string('style', v);
        });
        group.add(styleRow);

        const animRow = new Adw.ComboRow({
            title: 'Animazioni',
            model: Gtk.StringList.new(['PulsarOS', 'Stile Mac']),
        });
        animRow.selected = settings.get_string('animation') === 'mac' ? 1 : 0;
        animRow.connect('notify::selected', () => {
            const v = animRow.selected === 1 ? 'mac' : 'pulsar';
            if (settings.get_string('animation') !== v)
                settings.set_string('animation', v);
        });
        group.add(animRow);

        const blurRow = new Adw.SpinRow({
            title: 'Sfocatura (blur)',
            subtitle: 'Forza della sfocatura del vetro in stile Mac (0-24). Si applica subito.',
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: 24, step_increment: 1, page_increment: 1,
            }),
            digits: 0,
        });
        blurRow.value = settings.get_int('blur-radius');
        blurRow.connect('notify::value', () => {
            const v = Math.round(blurRow.value);
            if (settings.get_int('blur-radius') !== v)
                settings.set_int('blur-radius', v);
        });
        group.add(blurRow);

        const hoverRow = new Adw.SwitchRow({
            title: 'Ingrandimento tile al passaggio',
            subtitle: 'Ingrandisce leggermente il tile sotto il puntatore quando il Centro di Controllo è chiuso (nessun pannello aperto). Spento di default: attivalo se vuoi, può pesare sul vetro. Si applica subito.',
        });
        hoverRow.active = settings.get_boolean('tile-hover-scale');
        hoverRow.connect('notify::active', () => {
            if (settings.get_boolean('tile-hover-scale') !== hoverRow.active)
                settings.set_boolean('tile-hover-scale', hoverRow.active);
        });
        group.add(hoverRow);

        const note = new Gtk.Label({
            label: 'La grafica e le animazioni si applicano ricaricando l\'estensione.',
            wrap: true,
            xalign: 0,
            margin_top: 12,
        });
        note.add_css_class('dim-label');
        group.add(note);

        window.add(page);
    }
}
