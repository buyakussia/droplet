// Виджет «Не засыпать» (как Stay Awake в Droppy): шкала времени, «Запустить» — и компьютер
// не гасит экран и не уходит в сон, пока идёт отсчёт (или бессрочно — «∞»).
// В свёрнутой капле — значок экрана и оставшееся время; рядом с музыкой — пузырёк.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {vbox} from '../util.js';
import {Ruler, ring} from './pomodoro.js';

const INHIBIT_SUSPEND = 4;
const INHIBIT_IDLE = 8;

function fmt(sec) {
    sec = Math.max(0, Math.ceil(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export class AwakeWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = true;
        this._cookie = 0;
        this._endAt = 0;       // 0 — не запущено; -1 — бессрочно
        this._timer = 0;

        // --- свёрнутая капля и пузырёк
        this.compactLeading = new St.Icon({icon_name: 'video-display-symbolic', style_class: 'droplet-awake-compact-icon', y_align: Clutter.ActorAlign.CENTER});
        this._compactTime = new St.Label({style_class: 'droplet-pomo-compact', y_align: Clutter.ActorAlign.CENTER});
        this.compactTrailing = this._compactTime;
        this.bubble = new St.Icon({icon_name: 'video-display-symbolic', style_class: 'droplet-awake-bubble'});

        // --- страница
        this.page = vbox({style_class: 'droplet-page-awake'});
        const top = new St.BoxLayout({style_class: 'droplet-awake-top'});
        const mon = new St.Icon({icon_name: 'video-display-symbolic', style_class: 'droplet-awake-icon', y_align: Clutter.ActorAlign.CENTER});
        top.add_child(mon);
        this._forever = new St.Button({style_class: 'droplet-pomo-chip', label: '∞', can_focus: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: 'Бессрочно'});
        this._forever.connect('clicked', () => this._start(true));
        top.add_child(this._forever);
        top.add_child(new St.Widget({x_expand: true}));
        this._big = new St.Label({style_class: 'droplet-pomo-big droplet-awake-big', y_align: Clutter.ActorAlign.CENTER});
        top.add_child(this._big);
        this.page.add_child(top);
        this._ruler = new Ruler(v => {
            ctx.settings.set_int('awake-minutes', v);
            this._sync();
        });
        this._ruler.setRange(5, 240, ctx.settings.get_int('awake-minutes'));
        this.page.add_child(this._ruler.actor);
        this._btn = new St.Button({style_class: 'droplet-pomo-start droplet-awake-start', label: 'Запустить', can_focus: true, x_expand: true});
        this._btn.connect('clicked', () => (this._endAt ? this._stop() : this._start(false)));
        this.page.add_child(this._btn);
        this._sync();
    }

    compactPriority() {
        return this._endAt ? 80 : 0;
    }

    _remaining() {
        if (this._endAt === -1)
            return Infinity;
        if (!this._endAt)
            return this._ctx.settings.get_int('awake-minutes') * 60;
        return Math.max(0, (this._endAt - GLib.get_monotonic_time()) / 1e6);
    }

    _inhibit() {
        if (this._cookie)
            return;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['droplet', 0, 'Droplet: не засыпать', INHIBIT_SUSPEND | INHIBIT_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    [this._cookie] = conn.call_finish(res).deepUnpack();
                    if (!this._endAt)
                        this._uninhibit();
                } catch (e) {
                    log(`droplet: inhibit: ${e.message}`);
                }
            });
    }

    _uninhibit() {
        if (!this._cookie)
            return;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager', 'Uninhibit',
            new GLib.Variant('(u)', [this._cookie]), null, Gio.DBusCallFlags.NONE, -1, null, null);
        this._cookie = 0;
    }

    _start(forever) {
        this._endAt = forever ? -1 : GLib.get_monotonic_time() + this._ctx.settings.get_int('awake-minutes') * 60e6;
        this._inhibit();
        if (!this._timer) {
            this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (this._remaining() <= 0) {
                    this._stop();
                    this._ctx.island.showActivity({icon: 'video-display-symbolic', title: 'Можно засыпать', subtitle: 'Время «Не засыпать» вышло', duration: 2600});
                    return GLib.SOURCE_REMOVE;
                }
                this._sync();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._ctx.island.collapse();
        this._sync();
        this._ctx.compactChanged();
    }

    _stop() {
        this._endAt = 0;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._uninhibit();
        this._sync();
        this._ctx.compactChanged();
    }

    _sync() {
        const left = this._remaining();
        const text = left === Infinity ? '∞' : fmt(left);
        this._big.text = text;
        this._compactTime.text = left === Infinity ? '∞' : fmt(left).replace(/^0:/, '');
        this._btn.label = this._endAt ? 'Остановить' : 'Запустить';
        if (this._endAt === -1)
            this._forever.add_style_pseudo_class('checked');
        else
            this._forever.remove_style_pseudo_class('checked');
        this._ruler.actor.reactive = !this._endAt;
        this._ruler.actor.opacity = this._endAt ? 110 : 255;
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._uninhibit();
        this.compactLeading.destroy();
        this.compactTrailing.destroy();
        this.bubble.destroy();
        this.page.destroy();
    }
}
