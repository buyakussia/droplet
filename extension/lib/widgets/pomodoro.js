// Виджет «Таймер Pomodoro», как в Droppy.
//   Стоит: «Фокус … Перерыв», шкала-линейка, «Запустить», звук, «по умолчанию» и большой оранжевый отсчёт.
//   Идёт:  плоская строка — пауза, отмена, «Фокус 24:58».
// В свёрнутой капле — кольцо прогресса и оранжевое время; по окончании — звук и событие.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {vbox} from '../util.js';

const ORANGE = [1, 0.62, 0.04];
const STEP = 9;   // пикселей на минуту на шкале
const PHASES = {
    focus: {title: 'Фокус', key: 'pomodoro-focus', min: 5, max: 60},
    break: {title: 'Перерыв', key: 'pomodoro-break', min: 1, max: 30},
    long: {title: 'Длинный перерыв', key: 'pomodoro-long', min: 5, max: 45},
};

function fmt(sec) {
    sec = Math.max(0, Math.ceil(sec));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

export function ring(size, getFrac, color = ORANGE) {
    const area = new St.DrawingArea({width: size, height: size, y_align: Clutter.ActorAlign.CENTER});
    area.connect('repaint', a => {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const lw = Math.max(2, size * 0.13);
        const r = Math.min(w, h) / 2 - lw / 2;
        cr.setLineWidth(lw);
        cr.setLineCap(1);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
        cr.stroke();
        const frac = getFrac();
        if (frac > 0) {
            cr.setSourceRGBA(...color, 1);
            cr.arc(w / 2, h / 2, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
            cr.stroke();
        }
        cr.$dispose();
    });
    return area;
}

/** Шкала-линейка, как в Droppy: деления по минутам, подписи через 5, выбранное — в центре. Тянуть, щёлкать, крутить. */
export class Ruler {
    constructor(onChange) {
        this._onChange = onChange;
        this._min = 5;
        this._max = 60;
        this._value = 25;
        this.actor = new St.DrawingArea({style_class: 'droplet-ruler', reactive: true, x_expand: true});
        this.actor.connect('repaint', a => this._paint(a));
        this.actor.connect('button-press-event', (_a, e) => {
            this._grab = global.stage.grab(this.actor);
            this._fromEvent(e);
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('motion-event', (_a, e) => {
            if (this._grab)
                this._fromEvent(e);
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('button-release-event', () => {
            this._release();
            this._grab?.dismiss();
            this._grab = null;
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('scroll-event', (_a, e) => {
            const d = e.get_scroll_direction();
            const step = d === Clutter.ScrollDirection.UP || d === Clutter.ScrollDirection.RIGHT ? 1
                : d === Clutter.ScrollDirection.DOWN || d === Clutter.ScrollDirection.LEFT ? -1
                    : Math.sign(-(e.get_scroll_delta?.()[1] ?? 0));
            if (step)
                this._set(this._value + step);
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('destroy', () => this._grab?.dismiss());
    }

    setRange(min, max, value) {
        this._min = min;
        this._max = max;
        this._value = Math.max(min, Math.min(max, value));
        this.actor.queue_repaint();
    }

    // шкала прокручивается: выбранное значение всегда в центре, деление — STEP пикселей
    _x(v, w) {
        return w / 2 + (v - this._value) * STEP;
    }

    _fromEvent(e) {
        const [x] = e.get_coords();
        const [ax] = this.actor.get_transformed_position();
        if (this._dragX === undefined) {
            this._dragX = x;
            this._dragValue = this._value;
            this._dragMoved = false;
            return;
        }
        const dx = x - this._dragX;
        if (Math.abs(dx) > 3)
            this._dragMoved = true;
        if (this._dragMoved)
            this._set(Math.round(this._dragValue - dx / STEP));
        this._clickX = x - ax;
    }

    _release() {
        // простой щелчок по шкале — выбрать деление под курсором
        if (this._dragX !== undefined && !this._dragMoved && this._clickX !== undefined)
            this._set(Math.round(this._value + (this._clickX - this.actor.width / 2) / STEP));
        this._dragX = this._clickX = undefined;
    }

    _set(v) {
        v = Math.max(this._min, Math.min(this._max, v));
        if (v === this._value)
            return;
        this._value = v;
        this.actor.queue_repaint();
        this._onChange(v);
    }

    _paint(a) {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const base = h - 8;
        for (let v = this._min; v <= this._max; v++) {
            const x = Math.round(this._x(v, w)) + 0.5;
            if (x < 2 || x > w - 2)
                continue;
            // к краям шкала гаснет, как барабан
            const fade = Math.max(0, 1 - Math.abs(x - w / 2) / (w / 2));
            const sel = v === this._value;
            const major = v % 5 === 0;
            cr.setSourceRGBA(...(sel ? [1, 1, 1] : ORANGE), sel ? 1 : 0.25 + 0.65 * fade);
            cr.setLineWidth(sel ? 2.5 : 1.6);
            cr.moveTo(x, base - (sel ? 22 : 16));
            cr.lineTo(x, base);
            cr.stroke();
            if (major) {
                cr.selectFontFace('Sans', 0, 1);
                cr.setFontSize(11);
                const t = String(v);
                const ext = cr.textExtents(t);
                cr.setSourceRGBA(...(sel ? [1, 1, 1] : ORANGE), sel ? 1 : 0.3 + 0.6 * fade);
                cr.moveTo(x - ext.width / 2 - ext.xBearing, 12);
                cr.showText(t);
            }
        }
        // указатель-треугольник под выбранным делением
        const x = w / 2;
        cr.setSourceRGBA(...ORANGE, 1);
        cr.moveTo(x - 5, h);
        cr.lineTo(x + 5, h);
        cr.lineTo(x, h - 6);
        cr.closePath();
        cr.fill();
        cr.$dispose();
    }
}

export class PomodoroWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = true;
        this._phase = 'focus';
        this._running = false;
        this._paused = false;
        this._left = this._duration('focus');
        this._endAt = 0;
        this._done = 0;
        this._timer = 0;

        // --- свёрнутая капля: кольцо и оранжевое время
        this.compactLeading = ring(16, () => this._frac());
        this._compactTime = new St.Label({style_class: 'droplet-pomo-compact', y_align: Clutter.ActorAlign.CENTER});
        this.compactTrailing = this._compactTime;
        // пузырёк сбоку, когда в вырезе музыка
        this.bubble = ring(18, () => this._frac());

        // --- страница
        this.page = vbox({style_class: 'droplet-page-pomodoro'});

        // настройка (таймер стоит)
        this._setup = vbox({style_class: 'droplet-pomo-setup'});
        this._chips = new St.BoxLayout({style_class: 'droplet-pomo-chips', x_expand: true});
        this._setup.add_child(this._chips);
        this._ruler = new Ruler(v => {
            this._ctx.settings.set_int(PHASES[this._phase].key, v);
            this._left = v * 60;
            this._sync();
        });
        this._setup.add_child(this._ruler.actor);
        const bottom = new St.BoxLayout({style_class: 'droplet-pomo-bottom'});
        this._start = new St.Button({style_class: 'droplet-pomo-start', label: 'Запустить', can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._start.connect('clicked', () => this._toggle());
        bottom.add_child(this._start);
        // звук в конце: оранжевый — включён
        this._soundBtn = new St.Button({style_class: 'droplet-pomo-icon sound', child: new St.Icon({icon_name: 'audio-volume-high-symbolic'}), can_focus: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: 'Звук в конце'});
        this._soundBtn.connect('clicked', () => this._ctx.settings.set_boolean('pomodoro-sound', !this._ctx.settings.get_boolean('pomodoro-sound')));
        bottom.add_child(this._soundBtn);
        // вернуть длительность по умолчанию (25 / 5 мин)
        const reset = new St.Button({style_class: 'droplet-pomo-icon', child: new St.Icon({icon_name: 'alarm-symbolic'}), can_focus: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: 'По умолчанию'});
        reset.connect('clicked', () => {
            const key = PHASES[this._phase].key;
            this._ctx.settings.reset(key);
            this._left = this._duration(this._phase);
            this._sync();
        });
        bottom.add_child(reset);
        this._ctx.settings.connectObject('changed::pomodoro-sound', () => this._syncSound(), this);
        bottom.add_child(new St.Widget({x_expand: true}));
        this._bigTime = new St.Label({style_class: 'droplet-pomo-big', y_align: Clutter.ActorAlign.CENTER});
        bottom.add_child(this._bigTime);
        this._setup.add_child(bottom);
        this.page.add_child(this._setup);

        // напоминания (как в Droppy): переключатели-пилюли
        const rem = new St.BoxLayout({style_class: 'droplet-pomo-reminders'});
        rem.add_child(new St.Label({text: 'Напоминать:', style_class: 'droplet-pomo-remlabel', y_align: Clutter.ActorAlign.CENTER}));
        this._remChips = [];
        for (const [key, icon, label] of [['reminder-eyes', 'view-reveal-symbolic', 'Глаза'], ['reminder-water', 'weather-showers-symbolic', 'Вода'], ['reminder-stand', 'emoji-people-symbolic', 'Размяться']]) {
            const box = new St.BoxLayout({style_class: 'droplet-pomo-reminder-inner'});
            box.add_child(new St.Icon({icon_name: icon, y_align: Clutter.ActorAlign.CENTER}));
            box.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'droplet-pomo-reminder', child: box, can_focus: true});
            b.connect('clicked', () => ctx.settings.set_boolean(key, !ctx.settings.get_boolean(key)));
            rem.add_child(b);
            this._remChips.push([key, b]);
        }
        this._remRow = rem;
        const syncRem = () => {
            for (const [key, b] of this._remChips) {
                if (ctx.settings.get_boolean(key))
                    b.add_style_pseudo_class('checked');
                else
                    b.remove_style_pseudo_class('checked');
            }
        };
        ctx.settings.connectObject('changed::reminder-eyes', syncRem, 'changed::reminder-water', syncRem, 'changed::reminder-stand', syncRem, this);
        syncRem();

        // отсчёт (таймер идёт)
        this._runRow = new St.BoxLayout({style_class: 'droplet-pomo-run'});
        this._pauseBtn = new St.Button({style_class: 'droplet-pomo-pause', child: new St.Icon({icon_name: 'media-playback-pause-symbolic'}), can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._pauseBtn.connect('clicked', () => this._toggle());
        this._runRow.add_child(this._pauseBtn);
        const stop = new St.Button({style_class: 'droplet-pomo-icon', child: new St.Icon({icon_name: 'window-close-symbolic'}), can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        stop.connect('clicked', () => this._reset());
        this._runRow.add_child(stop);
        this._runRow.add_child(new St.Widget({x_expand: true}));
        this._runPhase = new St.Label({style_class: 'droplet-pomo-runphase', y_align: Clutter.ActorAlign.END});
        this._runRow.add_child(this._runPhase);
        this._runTime = new St.Label({style_class: 'droplet-pomo-big', y_align: Clutter.ActorAlign.CENTER});
        this._runRow.add_child(this._runTime);
        this.page.add_child(this._runRow);
        // напоминания — всегда внизу, и когда таймер стоит, и когда идёт
        this.page.add_child(this._remRow);

        this._sync();
        this._syncSound();
    }

    _syncSound() {
        const on = this._ctx.settings.get_boolean('pomodoro-sound');
        this._soundBtn.child.icon_name = on ? 'audio-volume-high-symbolic' : 'audio-volume-muted-symbolic';
        if (on)
            this._soundBtn.add_style_pseudo_class('checked');
        else
            this._soundBtn.remove_style_pseudo_class('checked');
    }

    _duration(phase) {
        return this._ctx.settings.get_int(PHASES[phase].key) * 60;
    }

    _remaining() {
        if (this._running && !this._paused)
            return Math.max(0, (this._endAt - GLib.get_monotonic_time()) / 1e6);
        return this._left;
    }

    _frac() {
        const total = this._duration(this._phase);
        return total ? 1 - this._remaining() / total : 0;
    }

    // как в Droppy: музыка остаётся в вырезе, таймер тогда уходит в пузырёк сбоку
    compactPriority() {
        return this._running ? 90 : 0;
    }

    _toggle() {
        if (!this._running || this._paused) {
            this._running = true;
            this._paused = false;
            this._endAt = GLib.get_monotonic_time() + this._left * 1e6;
        } else {
            this._left = this._remaining();
            this._paused = true;
        }
        this._tickSetup();
        this._sync();
        this._ctx.compactChanged();
    }

    _reset() {
        this._running = false;
        this._paused = false;
        this._left = this._duration(this._phase);
        this._tickSetup();
        this._sync();
        this._ctx.compactChanged();
    }

    _choosePhase(phase) {
        if (this._running)
            return;
        this._phase = phase;
        this._left = this._duration(phase);
        this._sync();
    }

    _finish() {
        const was = this._phase;
        if (was === 'focus') {
            this._done += 1;
            const every = this._ctx.settings.get_int('pomodoro-every');
            this._phase = this._done % every === 0 ? 'long' : 'break';
        } else {
            this._phase = 'focus';
        }
        this._left = this._duration(this._phase);
        const autostart = was === 'focus';
        this._running = autostart;
        this._paused = false;
        this._endAt = GLib.get_monotonic_time() + this._left * 1e6;
        try {
            if (this._ctx.settings.get_boolean('pomodoro-sound'))
                global.display.get_sound_player().play_from_theme('complete', 'Pomodoro', null);
        } catch (e) {}
        this._ctx.island.showActivity({
            icon: 'alarm-symbolic',
            title: was === 'focus' ? 'Фокус окончен' : 'Перерыв окончен',
            subtitle: was === 'focus' ? `${PHASES[this._phase].title} — ${this._duration(this._phase) / 60} мин` : 'Нажмите, чтобы начать фокус',
            accent: 'rgb(255,159,10)',
            duration: 4000,
            onClick: () => this._ctx.showTab('pomodoro'),
        });
        this._tickSetup();
        this._sync();
        this._ctx.compactChanged();
    }

    _tickSetup() {
        const need = this._running && !this._paused;
        if (need && !this._timer) {
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                if (this._remaining() <= 0)
                    this._finish();
                else
                    this._sync();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!need && this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
    }

    _sync() {
        const rem = fmt(this._remaining());
        const ph = PHASES[this._phase];
        this._compactTime.text = rem;
        this._bigTime.text = rem;
        this._runTime.text = rem;
        this._runPhase.text = this._paused ? 'Пауза' : ph.title;
        this._pauseBtn.child.icon_name = this._paused ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';

        const setupShown = !this._running;
        if (this._setup.visible !== setupShown || this._runRow.visible === setupShown) {
            this._setup.visible = setupShown;
            this._runRow.visible = !setupShown;
            this._ctx.relayout();
        }
        if (setupShown) {
            this._chips.destroy_all_children();
            for (const [id, label] of [['focus', 'Фокус'], ['break', 'Перерыв']]) {
                const on = id === this._phase || (id === 'break' && this._phase === 'long');
                if (id === 'break')
                    this._chips.add_child(new St.Widget({x_expand: true}));
                const b = new St.Button({style_class: 'droplet-pomo-chip', label, can_focus: true});
                if (on)
                    b.add_style_pseudo_class('checked');
                b.connect('clicked', () => this._choosePhase(id));
                this._chips.add_child(b);
            }
            this._ruler.setRange(ph.min, ph.max, this._ctx.settings.get_int(ph.key));
        }
        this.compactLeading.queue_repaint();
        this.bubble.queue_repaint();
    }

    destroy() {
        this._ctx.settings.disconnectObject(this);
        if (this._timer)
            GLib.source_remove(this._timer);
        this.compactLeading.destroy();
        this.compactTrailing.destroy();
        this.bubble.destroy();
        this.page.destroy();
    }
}
