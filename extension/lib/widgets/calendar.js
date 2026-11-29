// Виджет «Календарь», как в Droppy: слева «ВС 29 Н48» и ближайшие события карточками
// с цветной полоской, справа — сетка месяца, сегодня в красном кружке.
// События — из календарей GNOME (Evolution / онлайн-аккаунты).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Calendar from 'resource:///org/gnome/shell/ui/calendar.js';

import {vbox} from '../util.js';

const DAY = 24 * 3600 * 1000;
const COLORS = ['blue', 'orange', 'purple', 'green'];

function startOfDay(d) {
    const r = new Date(d.getTime());
    r.setHours(0, 0, 0, 0);
    return r;
}

function timeOf(d) {
    return GLib.DateTime.new_from_unix_local(Math.floor(d.getTime() / 1000)).format('%H:%M');
}

export class CalendarWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = false;
        this.compactLeading = null;
        this.compactTrailing = null;
        this._offset = 0;   // листание месяцев

        this.page = new St.BoxLayout({style_class: 'droplet-page-calendar'});
        const left = vbox({style_class: 'droplet-cal-left', x_expand: true});
        const head = new St.BoxLayout({style_class: 'droplet-cal-head'});
        this._weekday = new St.Label({style_class: 'droplet-cal-weekday', y_align: Clutter.ActorAlign.END});
        this._dayNum = new St.Label({style_class: 'droplet-cal-daynum', y_align: Clutter.ActorAlign.END});
        this._week = new St.Label({style_class: 'droplet-cal-week', y_align: Clutter.ActorAlign.END});
        head.add_child(this._weekday);
        head.add_child(this._dayNum);
        head.add_child(this._week);
        left.add_child(head);
        this._events = vbox({style_class: 'droplet-cal-events'});
        left.add_child(this._events);
        this.page.add_child(left);

        const right = vbox({style_class: 'droplet-cal-right'});
        const mhead = new St.BoxLayout({style_class: 'droplet-cal-mhead'});
        const nav = (icon, d) => {
            const b = new St.Button({style_class: 'droplet-cal-nav', child: new St.Icon({icon_name: icon}), can_focus: true});
            b.connect('clicked', () => {
                this._offset += d;
                this._fillMonth();
            });
            return b;
        };
        mhead.add_child(nav('go-previous-symbolic', -1));
        mhead.add_child(nav('go-next-symbolic', 1));
        mhead.add_child(new St.Widget({x_expand: true}));
        this._monthLabel = new St.Label({style_class: 'droplet-cal-monthname', y_align: Clutter.ActorAlign.CENTER});
        mhead.add_child(this._monthLabel);
        right.add_child(mhead);
        this._grid = vbox({style_class: 'droplet-cal-grid'});
        right.add_child(this._grid);
        this.page.add_child(right);

        try {
            this._source = new Calendar.DBusEventSource();
            this._source.connectObject('changed', () => this._syncEvents(), this);
        } catch (e) {
            this._source = null;
        }
        this._sync();
    }

    compactPriority() {
        return 0;
    }

    _sync() {
        const now = GLib.DateTime.new_now_local();
        this._weekday.text = now.format('%a').toUpperCase();
        this._dayNum.text = now.format('%-d');
        this._week.text = `Н${now.get_week_of_year()}`;
        this._from = startOfDay(new Date());
        this._to = new Date(this._from.getTime() + 2 * DAY);
        this._source?.requestRange(this._from, this._to);
        this._offset = 0;
        this._syncEvents();
        this._fillMonth();
    }

    /** Сетка месяца с понедельника; сегодня — в красном кружке, выходные — приглушённые. */
    _fillMonth() {
        this._grid.destroy_all_children();
        const today = new Date();
        const first = new Date(today.getFullYear(), today.getMonth() + this._offset, 1);
        this._monthLabel.text = GLib.DateTime.new_local(first.getFullYear(), first.getMonth() + 1, 1, 0, 0, 0)
            .format('%b').replace('.', '').toUpperCase();
        const names = new St.BoxLayout({style_class: 'droplet-cal-row'});
        for (const n of ['П', 'В', 'С', 'Ч', 'П', 'С', 'В'])
            names.add_child(new St.Label({text: n, style_class: 'droplet-cal-cell head'}));
        this._grid.add_child(names);
        const shift = (first.getDay() + 6) % 7;
        const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
        let row = null;
        for (let i = 0; i < shift + days; i++) {
            if (i % 7 === 0) {
                row = new St.BoxLayout({style_class: 'droplet-cal-row'});
                this._grid.add_child(row);
            }
            const d = i - shift + 1;
            const cell = new St.Label({text: d > 0 ? `${d}` : '', style_class: 'droplet-cal-cell'});
            if (d > 0 && i % 7 >= 5)
                cell.add_style_class_name('weekend');
            if (d === today.getDate() && this._offset === 0)
                cell.add_style_class_name('today');
            row.add_child(cell);
        }
        this._ctx.relayout();
    }

    _syncEvents() {
        this._events.destroy_all_children();
        const now = Date.now();
        const list = (this._source?.getEvents(this._from, this._to) ?? [])
            .filter(e => e.end.getTime() > now)
            .sort((a, b) => a.date - b.date)
            .slice(0, 4);
        if (!list.length) {
            const msg = this._source?.hasCalendars === false ? 'Календари не подключены' : 'Сегодня и завтра\nсобытий нет';
            this._events.add_child(new St.Label({text: msg, style_class: 'droplet-dim droplet-cal-empty'}));
        }
        const tomorrow = this._from.getTime() + DAY;
        list.forEach((e, i) => {
            const card = new St.BoxLayout({style_class: `droplet-cal-event ${COLORS[i % COLORS.length]}`});
            card.add_child(new St.Widget({style_class: 'droplet-cal-bar', y_expand: true}));
            const col = vbox({x_expand: true});
            const title = new St.Label({text: e.summary || 'Без названия', style_class: 'droplet-cal-title'});
            title.clutter_text.ellipsize = 3;
            col.add_child(title);
            const allDay = e.end - e.date >= DAY - 1000 && e.date.getHours() === 0;
            const when = allDay ? 'весь день' : `${timeOf(e.date)} – ${timeOf(e.end)}`;
            col.add_child(new St.Label({text: e.date.getTime() >= tomorrow ? `завтра, ${when}` : when, style_class: 'droplet-cal-time'}));
            card.add_child(col);
            this._events.add_child(card);
        });
        this._ctx.relayout();
    }

    onPageShown(shown) {
        if (shown)
            this._sync();
    }

    destroy() {
        this._source?.disconnectObject(this);
        this._source?.destroy?.();
        this.page.destroy();
    }
}
