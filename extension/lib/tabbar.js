// Стеклянная пилюля навигации под раскрытой каплей (как в Droppy):
// «Главная», «Полка» (со счётчиком файлов), «Виджеты», разделитель, настройки.
// Подсветка активной кнопки перетекает к выбранному значку на пружине.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Animator, Spring} from './spring.js';

export const TabBar = GObject.registerClass({
    Signals: {'activate': {param_types: [GObject.TYPE_STRING]}},
}, class TabBar extends St.Widget {
    _init() {
        super._init({style_class: 'droplet-tabs', layout_manager: new Clutter.FixedLayout(), reactive: true});
        this._indicator = new St.Widget({style_class: 'droplet-tab-indicator'});
        this.add_child(this._indicator);
        this._box = new St.BoxLayout({style_class: 'droplet-tab-box'});
        this.add_child(this._box);
        this._buttons = new Map();
        this._active = null;
        this._x = new Spring(0, {stiffness: 260, damping: 22});
        this._w = new Spring(0, {stiffness: 260, damping: 22});
        this._animator = new Animator(this, dt => {
            this._x.step(dt);
            this._w.step(dt);
            this._place();
            return !(this._x.settled && this._w.settled);
        });
        this._box.connect('notify::allocation', () => this._moveTo(this._active, true));
        this.connect('destroy', () => this._animator.destroy());
    }

    vfunc_get_preferred_width(forHeight) {
        return this._box.get_preferred_width(forHeight);
    }

    vfunc_get_preferred_height(forWidth) {
        return this._box.get_preferred_height(forWidth);
    }

    /** @param tabs [{id, icon, title, badge?, separator?}] — separator: черта перед кнопкой */
    setTabs(tabs) {
        this._box.destroy_all_children();
        this._buttons.clear();
        this._badges = new Map();
        for (const {id, icon, title, badge, separator} of tabs) {
            if (separator)
                this._box.add_child(new St.Widget({style_class: 'droplet-tab-sep', y_align: Clutter.ActorAlign.CENTER}));
            const inner = new St.BoxLayout({style_class: 'droplet-tab-inner'});
            inner.add_child(typeof icon === 'string'
                ? new St.Icon({icon_name: icon, y_align: Clutter.ActorAlign.CENTER})
                : new St.Icon({gicon: icon, y_align: Clutter.ActorAlign.CENTER}));
            const count = new St.Label({style_class: 'droplet-tab-badge', y_align: Clutter.ActorAlign.CENTER, visible: false});
            inner.add_child(count);
            const b = new St.Button({style_class: 'droplet-tab', child: inner, accessible_name: title, can_focus: true});
            b.connect('clicked', () => this.emit('activate', id));
            this._box.add_child(b);
            this._buttons.set(id, b);
            this._badges.set(id, count);
            this.setBadge(id, badge);
        }
    }

    /** Число рядом со значком (например, сколько файлов на полке); 0 или пусто — скрыть. */
    setBadge(id, n) {
        const l = this._badges?.get(id);
        if (!l)
            return;
        l.visible = Boolean(n);
        l.text = n ? `${n}` : '';
    }

    setActive(id) {
        const prev = this._active;
        this._active = id;
        for (const [k, b] of this._buttons) {
            if (k === id)
                b.add_style_pseudo_class('checked');
            else
                b.remove_style_pseudo_class('checked');
        }
        this._moveTo(id, prev === null);
    }

    _moveTo(id, snap) {
        const b = this._buttons.get(id);
        if (!b || !b.get_stage())
            return;
        const box = b.get_allocation_box();
        // кнопку ещё не разместили (координаты бесконечные) — подождём notify::allocation
        if (!Number.isFinite(box.x1) || !Number.isFinite(box.x2) || box.x2 <= box.x1)
            return;
        for (const sp of [this._x, this._w]) {
            if (!Number.isFinite(sp.value) || !Number.isFinite(sp.velocity)) {
                sp.value = 0;
                sp.velocity = 0;
            }
        }
        this._x.target = box.x1;
        this._w.target = box.x2 - box.x1;
        // подсветка — ровно по кнопке и по высоте тоже, иначе у крайних кнопок она вылезает за скругление
        this._y = Math.round(box.y1);
        this._hgt = Math.round(box.y2 - box.y1);
        if (snap || this._w.value === 0) {
            this._x.snap();
            this._w.snap();
            this._place();
        } else {
            this._animator.start();
        }
    }

    _place() {
        const h = this._hgt ?? this._box.height;
        // подсветка слегка «растягивается» в полёте — как капля жидкости (но не за края пилюли)
        const stretch = Math.min(8, Math.abs(this._x.velocity) * 0.015);
        const pad = 4;
        const x = Math.max(pad, Math.round(this._x.value - stretch / 2));
        const w = Math.min(Math.round(this._w.value + stretch), this._box.width - pad - x);
        this._indicator.set_position(x, this._y ?? 0);
        this._indicator.set_size(Math.max(1, w), h);
    }
});
