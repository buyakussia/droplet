// Виджет «Заметки», как в Droppy: жёлтая пилюля «Заметки», справа «копировать» и «очистить»,
// по центру — когда правили, ниже — сам текст. Сохраняется сам.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {vbox} from '../util.js';

export class NotesWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = false;
        this.compactLeading = null;
        this.compactTrailing = null;
        this._saveId = 0;

        this.page = vbox({style_class: 'droplet-page-notes'});
        const head = new St.BoxLayout({style_class: 'droplet-notes-head'});
        const pill = new St.BoxLayout({style_class: 'droplet-notes-pill', y_align: Clutter.ActorAlign.CENTER});
        pill.add_child(new St.Icon({icon_name: 'document-edit-symbolic', y_align: Clutter.ActorAlign.CENTER}));
        pill.add_child(new St.Label({text: 'Заметки', y_align: Clutter.ActorAlign.CENTER}));
        head.add_child(pill);
        head.add_child(new St.Widget({x_expand: true}));
        const round = (icon, tip, fn) => {
            const b = new St.Button({style_class: 'droplet-notes-button', child: new St.Icon({icon_name: icon}), accessible_name: tip, can_focus: true});
            b.connect('clicked', fn);
            head.add_child(b);
        };
        round('edit-copy-symbolic', 'Скопировать', () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._entry.text));
        round('edit-clear-all-symbolic', 'Очистить', () => {
            this._entry.text = '';
        });
        this.page.add_child(head);
        this._edited = new St.Label({style_class: 'droplet-notes-date', x_align: Clutter.ActorAlign.CENTER});
        this.page.add_child(this._edited);
        this._syncEdited();

        this._entry = new St.Entry({
            style_class: 'droplet-notes-entry',
            hint_text: 'Запишите мысль…',
            can_focus: true,
            x_expand: true,
        });
        const text = this._entry.clutter_text;
        text.single_line_mode = false;
        text.activatable = false;
        text.line_wrap = true;
        text.line_wrap_mode = 2; // WORD_CHAR
        this._entry.text = ctx.settings.get_string('notes');
        text.connect('text-changed', () => this._scheduleSave());
        // GNOME отдаёт клавиатуру панели только при захвате — берём его по щелчку в поле
        this._entry.connect('button-press-event', () => {
            ctx.island.grabKeyboard(text);
            return Clutter.EVENT_PROPAGATE;
        });
        text.connect('key-focus-in', () => ctx.island.grabKeyboard(null));
        // St.Entry ставит текст по центру своей высоты, поэтому высоту даёт «лист» вокруг,
        // а поле растёт вместе с текстом и прижато к верху
        this._sheet = vbox({style_class: 'droplet-notes-sheet', reactive: true});
        this._entry.y_align = Clutter.ActorAlign.START;
        this._sheet.add_child(this._entry);
        this._sheet.connect('button-press-event', () => {
            ctx.island.grabKeyboard(text);
            return Clutter.EVENT_STOP;
        });
        this.page.add_child(this._sheet);
    }

    compactPriority() {
        return 0;
    }

    _scheduleSave() {
        if (this._saveId)
            GLib.source_remove(this._saveId);
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
            this._saveId = 0;
            this._ctx.settings.set_string('notes', this._entry.text);
            this._ctx.settings.set_int64('notes-edited', GLib.DateTime.new_now_local().to_unix());
            this._syncEdited();
            return GLib.SOURCE_REMOVE;
        });
        this._ctx.relayout();
    }

    _syncEdited() {
        const t = this._ctx.settings.get_int64('notes-edited');
        this._edited.text = t ? GLib.DateTime.new_from_unix_local(t).format('%-d %B %Y в %H:%M') : '';
        this._edited.visible = Boolean(t);
    }

    onPageShown(shown) {
        if (!shown)
            this._ctx.island.releaseKeyboard();
    }

    destroy() {
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._ctx.settings.set_string('notes', this._entry.text);
        }
        this.page.destroy();
    }
}
