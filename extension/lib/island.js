// Сама «капля»: форма, состояния, вкладки и жесты.
//
// Состояния:
//   compact  — пилюля в панели на месте часов (время; если что-то «живое» — по бокам от него);
//   peek     — при наведении: пилюля чуть шире и показывает бегущую строку (например, трек);
//   activity — короткое событие: уведомление, трек, файлы на полке… потом снова compact;
//   hud      — громкость / яркость тонкой полоской прямо в капле;
//   drop     — над каплей тащат файлы: «отпустите, чтобы положить на полку»;
//   expanded — капля «стекает» из панели; под ней отделяется капелька вкладок.
//
// Все размеры ведут пружины (spring.js): смена состояния посреди движения не даёт рывков.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Animator, Spring} from './spring.js';
import {drawDroplet} from './shape.js';
import {Glass} from './glass.js';
import {LiquidGlass} from './liquid.js';
import {vbox} from './util.js';

const FILLET = 16;          // запас по бокам под вогнутые скругления
const WOBBLE_ROOM = 12;     // запас снизу под «провисание» края
const EXPANDED_RADIUS = 28;
const COMPACT_PAD = 26;
const HOVER_GROW = 10;
const TABS_GAP = 10;        // расстояние между каплей и капелькой вкладок
const COLLAPSE_DELAY = 650;
const HOVER_EXPAND_DELAY = 220;
const PEEK_DELAY = 260;
const BUBBLE_GAP = 6;       // зазор между вырезом и «пузырьком» второго события

// Подобраны под ощущение Dynamic Island: ~0,5 с на раскрытие, лёгкий «перелёт» по высоте.
const SPRING_W = {stiffness: 190, damping: 22.5};
const SPRING_H = {stiffness: 165, damping: 20.5};
const SPRING_M = {stiffness: 200, damping: 26};
const SPRING_T = {stiffness: 150, damping: 18.5}; // вкладки отрываются с лёгким «пружинением»
const SPRING_B = {stiffness: 170, damping: 18};   // пузырёк отделяется от выреза, как капля

const LAYERS = ['compact', 'activity', 'hud', 'drop', 'expanded'];

export const Island = GObject.registerClass({
    Signals: {'state-changed': {param_types: [GObject.TYPE_STRING]}},
}, class Island extends St.Widget {
    _init(settings) {
        super._init({
            name: 'droplet',
            reactive: true,
            track_hover: true,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._settings = settings;
        this._panel = Main.panel.height;
        this._state = 'compact';
        this._timeouts = new Map();
        this._tabsActor = null;
        this._ox = FILLET;
        this.locked = false;
        this.peekProvider = null;   // () => строка для бегущей строки при наведении или null
        this.onScroll = null;
        this.onExpand = null;       // () => перед раскрытием (выбрать вкладку)
        this.onSwipe = null;        // (±1) => листнуть страницу
        this.lowPower = false;      // низкий заряд: без «стекла», только чёрное

        this._bg = new St.DrawingArea({style_class: 'droplet-bg'});
        this._bg.connect('repaint', area => this._repaint(area));
        this.add_child(this._bg);
        // под «стеклом» — жидкое стекло (шейдер с линзой); если шейдер не завёлся — простое размытие
        try {
            this._glass = new LiquidGlass(this, this._bg, settings);
            this._liquid = true;
        } catch (e) {
            logError(e, 'droplet: liquid glass');
            this._glass = new Glass(this, this._bg);
            this._liquid = false;
        }

        // всё содержимое — в отдельном слое, который обрезается по телу капли
        this._content = new St.Widget({layout_manager: new Clutter.FixedLayout()});
        this.add_child(this._content);

        // --- свёрнутая: [слева] [время или бегущая строка] [справа]
        this._clock = new GnomeDesktop.WallClock();
        this._clockLabel = new St.Label({style_class: 'droplet-clock', y_align: Clutter.ActorAlign.CENTER});
        this._clock.connectObject('notify::clock', () => this._syncClock(), this);
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._iface.connectObject('changed::clock-format', () => this._syncClock(), this);
        this._marquee = new St.Widget({style_class: 'droplet-marquee', clip_to_allocation: true, y_align: Clutter.ActorAlign.CENTER, layout_manager: new Clutter.FixedLayout()});
        this._marqueeLabel = new St.Label({style_class: 'droplet-marquee-text'});
        this._marquee.add_child(this._marqueeLabel);
        this._center = new St.Bin({y_align: Clutter.ActorAlign.CENTER, child: this._clockLabel});
        this._compact = new St.BoxLayout({style_class: 'droplet-compact', y_align: Clutter.ActorAlign.CENTER});
        this._leading = new St.Bin({y_align: Clutter.ActorAlign.CENTER});
        this._trailing = new St.Bin({y_align: Clutter.ActorAlign.CENTER});
        this._compact.add_child(this._leading);
        this._compact.add_child(this._center);
        this._compact.add_child(this._trailing);
        this._content.add_child(this._compact);
        this._syncClock();

        this._activity = new St.BoxLayout({style_class: 'droplet-activity', opacity: 0, visible: false});
        this._content.add_child(this._activity);

        this._hud = new St.BoxLayout({style_class: 'droplet-hud', opacity: 0, visible: false});
        this._content.add_child(this._hud);

        this._drop = vbox({style_class: 'droplet-drop', opacity: 0, visible: false});
        this._drop.add_child(new St.Icon({icon_name: 'folder-download-symbolic', style_class: 'droplet-drop-icon', x_align: Clutter.ActorAlign.CENTER}));
        this._dropLabel = new St.Label({text: 'Отпустите, чтобы положить на полку', style_class: 'droplet-drop-label', x_align: Clutter.ActorAlign.CENTER});
        this._drop.add_child(this._dropLabel);
        this._content.add_child(this._drop);

        this._expanded = vbox({style_class: 'droplet-expanded', opacity: 0, visible: false});
        this._content.add_child(this._expanded);

        // «пузырёк» справа от выреза: второе живое событие (таймер, «не засыпать»), как в Droppy
        this._bubble = new St.Bin({style_class: 'droplet-bubble', opacity: 0, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._bubble);

        // размеры считаются после добавления на экран (start())
        this._w = new Spring(0, SPRING_W);
        this._h = new Spring(this._panel, SPRING_H);
        this._m = new Spring(0, SPRING_M);
        this._t = new Spring(0, SPRING_T);   // 0 — вкладки спрятаны в капле, 1 — отделились
        this._b = new Spring(0, SPRING_B);   // 0 — пузырька нет, 1 — отделился
        this._animator = new Animator(this, dt => this._frame(dt));
        this._applySpeed();

        this.connect('notify::hover', () => this._onHover());
        this.connect('button-release-event', (_a, e) => this._onClick(e));
        this.connect('scroll-event', (_a, e) => this._onScroll(e));
        this.connect('key-press-event', (_a, e) => this._onKey(e));
        this.connect('destroy', () => this._onDestroy());
        Main.layoutManager.connectObject('monitors-changed', () => this._kick(true), this);
        settings.connectObject('changed::shape', () => this._kick(),
            'changed::finish', () => this._kick(),
            'changed::outline', () => this._bg.queue_repaint(),
            'changed::glass-level', () => this._kick(),
            'changed::glass-blur', () => this._kick(),
            'changed::glass-refraction', () => this._kick(),
            'changed::glass-light-angle', () => this._kick(),
            'changed::glass-style', () => this._kick(),
            'changed::notch-width', () => this._kick(),
            'changed::show-bubble', () => this._kick(),
            'changed::animation-speed', () => this._applySpeed(), this);
    }

    /** Вызывается после добавления на сцену. */
    start() {
        this._started = true;
        this._kick(true);
        // заранее рассчитать стили скрытого содержимого: иначе первое раскрытие после входа
        // спотыкается (~150 мс), пока GNOME впервые применяет CSS ко всем страницам
        this._addTimeout('prewarm', 1500, () => this.prewarm());
    }

    prewarm() {
        for (const layer of [this._expanded, this._activity, this._drop]) {
            if (this._state === 'expanded' || layer.visible)
                continue;
            layer.opacity = 0;
            layer.reactive = false;
            layer.visible = true;
            layer.get_preferred_height(-1);
            layer.visible = false;
        }
        this._tabsActor?.get_preferred_height(-1);
    }

    get state() {
        return this._state;
    }

    // ------------------------------------------------------------------ содержимое

    _syncClock() {
        // только время, как в Dynamic Island; дата — в раскрытой капле
        const fmt = this._iface?.get_string('clock-format') === '12h' ? '%l:%M' : '%H:%M';
        this._clockLabel.text = GLib.DateTime.new_now_local().format(fmt).trim();
        this._kick();
    }

    /** Виджет с наивысшим приоритетом показывает себя по бокам от времени. */
    setCompact(leading, trailing) {
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: compact ${leading ? leading.style_class : 'clock'}`);
        const swap = (bin, actor) => {
            if (bin.child === actor)
                return;
            const old = bin.child;
            if (old)
                bin.set_child(null);
            actor?.get_parent()?.remove_child(actor);
            bin.set_child(actor ?? null);
        };
        swap(this._leading, leading);
        swap(this._trailing, trailing);
        this._kick();
    }

    /** Второе живое событие — пузырёк справа от выреза (только в свёрнутом виде). */
    setBubble(actor) {
        if (this._bubble.child === actor)
            return;
        const old = this._bubble.child;
        if (old)
            this._bubble.set_child(null);
        actor?.get_parent()?.remove_child(actor);
        this._bubble.set_child(actor ?? null);
        this._kick();
    }

    /** Сменили страницу: содержимое проявится, когда форма дорастёт до нового размера. */
    revealExpanded() {
        if (this._state !== 'expanded')
            return;
        this._expanded.remove_all_transitions();
        this._opening = true;
        this._expanded.opacity = 0;
        this._kick();
    }

    /** Содержимое раскрытой капли. */
    setExpandedContent(actor) {
        this._expanded.destroy_all_children();
        if (actor)
            this._expanded.add_child(actor);
        this._kick();
    }

    /** Капелька вкладок под раскрытой каплей (рисуется вместе с каплей). */
    setTabs(actor) {
        if (this._tabsActor) {
            this.remove_child(this._tabsActor);
            this._tabsActor = null;
        }
        if (actor) {
            this._tabsActor = actor;
            actor.opacity = this._state === 'expanded' ? 255 : 0;
            this.add_child(actor);
        }
        this._kick();
    }

    /** Содержимое поменяло размер — пересчитать форму. */
    relayout() {
        this._kick();
    }

    _iconActor(icon, style = 'droplet-activity-icon') {
        if (!icon || icon instanceof Clutter.Actor)
            return icon ?? null;
        return typeof icon === 'string'
            ? new St.Icon({icon_name: icon, style_class: style})
            : new St.Icon({gicon: icon, style_class: style});
    }

    /**
     * Короткое событие в капле.
     * @param {object} a  icon (актёр | Gio.Icon | имя), title, subtitle, progress (0…1),
     *                    accent (цвет CSS), duration (мс), onClick, private (не показывать на блокировке)
     * @returns {boolean} показано ли
     */
    showActivity(a) {
        if (!this._started || this._state === 'expanded' || this._state === 'drop')
            return false;
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: activity ${a.title}`);
        if (this.locked && a.private)
            return false;
        this._activity.destroy_all_children();
        const icon = this._iconActor(a.icon);
        if (icon)
            this._activity.add_child(icon);
        const text = vbox({y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        const title = new St.Label({text: a.title ?? '', style_class: 'droplet-activity-title'});
        title.clutter_text.ellipsize = 3; // END
        text.add_child(title);
        if (a.subtitle) {
            const sub = new St.Label({text: a.subtitle, style_class: 'droplet-activity-subtitle'});
            sub.clutter_text.ellipsize = 3;
            text.add_child(sub);
        }
        if (a.progress !== undefined && a.progress !== null)
            text.add_child(this._bar(a.progress, a.accent, 'droplet-progress'));
        this._activity.add_child(text);
        // справа — кольцо с числом (заряд наушников, батареи) или галочка (файл скачан)
        if (a.ring)
            this._activity.add_child(this._ring(a.ring));

        this._activityOnClick = a.onClick ?? null;
        this._setState('activity');
        this._addTimeout('activity', a.duration ?? 2600, () => {
            if (this._state === 'activity')
                this._setState('compact');
        });
        return true;
    }

    /** Кольцо как в Droppy: {value 0…1, label, color [r,g,b], check} */
    _ring({value = 1, label = '', color = [0.2, 0.84, 0.35], check = false}) {
        const area = new St.DrawingArea({style_class: 'droplet-activity-ring', y_align: Clutter.ActorAlign.CENTER});
        area.connect('repaint', a => {
            const cr = a.get_context();
            const [w, h] = a.get_surface_size();
            const lw = 3;
            const r = Math.min(w, h) / 2 - lw / 2 - 0.5;
            cr.setLineWidth(lw);
            cr.setLineCap(1);
            cr.setSourceRGBA(...color, 0.25);
            cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
            cr.stroke();
            cr.setSourceRGBA(...color, 1);
            cr.arc(w / 2, h / 2, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, Math.min(1, value)));
            cr.stroke();
            if (check) {
                cr.setLineWidth(2.4);
                cr.moveTo(w * 0.32, h * 0.52);
                cr.lineTo(w * 0.45, h * 0.65);
                cr.lineTo(w * 0.69, h * 0.38);
                cr.stroke();
            } else if (label) {
                cr.selectFontFace('Sans', 0, 1);
                cr.setFontSize(label.length > 2 ? 10 : 12);
                const ext = cr.textExtents(label);
                cr.moveTo(w / 2 - ext.width / 2 - ext.xBearing, h / 2 - ext.height / 2 - ext.yBearing);
                cr.showText(label);
            }
            cr.$dispose();
        });
        return area;
    }

    _bar(value, accent, style) {
        const track = new St.Widget({style_class: style, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const fill = new St.Widget({style_class: `${style}-fill`});
        if (accent)
            fill.style = `background-color: ${accent};`;
        track.add_child(fill);
        track._fill = fill;
        track._value = Math.max(0, Math.min(1, value));
        track.connect('notify::allocation', () => {
            fill.height = track.height;
            fill.width = Math.round(track.width * track._value);
        });
        return track;
    }

    /** Громкость / яркость тонкой полоской в капле (вместо окошка GNOME). */
    showHud({icon, level, label}) {
        if (!this._started || this._state === 'expanded' || this._state === 'drop')
            return false;
        const value = Math.max(0, Math.min(1, level));
        if (this._state === 'hud' && this._hudBar) {
            // повторное нажатие — плавно двигаем полоску, а не перестраиваем
            this._hudIcon.icon_name = typeof icon === 'string' ? icon : this._hudIcon.icon_name;
            if (icon && typeof icon !== 'string')
                this._hudIcon.gicon = icon;
            this._hudBar._value = value;
            this._hudBar._fill.ease({width: Math.round(this._hudBar.width * value), duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._hudValue.text = label ?? `${Math.round(level * 100)}`;
        } else {
            this._hud.destroy_all_children();
            this._hudIcon = this._iconActor(icon ?? 'audio-volume-high-symbolic', 'droplet-hud-icon');
            this._hud.add_child(this._hudIcon);
            this._hudBar = this._bar(value, null, 'droplet-hud-bar');
            this._hud.add_child(this._hudBar);
            this._hudValue = new St.Label({text: label ?? `${Math.round(level * 100)}`, style_class: 'droplet-hud-value', y_align: Clutter.ActorAlign.CENTER});
            this._hud.add_child(this._hudValue);
            this._setState('hud');
        }
        this._addTimeout('hud', 1500, () => {
            if (this._state === 'hud')
                this._setState('compact');
        });
        return true;
    }

    /** Над каплей тащат файлы. */
    setDropHover(on, count = 0) {
        if (on) {
            this._dropLabel.text = count > 1 ? `Отпустите — ${count} файла(ов) на полку` : 'Отпустите, чтобы положить на полку';
            if (this._state !== 'drop')
                this._setState('drop');
        } else if (this._state === 'drop') {
            this._setState('compact');
        }
    }

    // ------------------------------------------------------------------ состояния

    /** Курсор над пузырьком второго события? (тогда раскрываемся сразу на нём) */
    _pointerOnBubble() {
        const g = this._bubbleGeo;
        if (!g || !this._bubble.child || this._b.value < 0.5)
            return false;
        const [px, py] = global.get_pointer();
        const [ax, ay] = this.get_transformed_position();
        return Math.hypot(px - (ax + g.cx), py - (ay + g.cy)) <= g.r + 6;
    }

    expand() {
        if (this._state === 'expanded')
            return;
        // щелчок или наведение на пузырёк (таймер рядом с музыкой) — открываем его, а не музыку
        this.expandTarget = this._pointerOnBubble() ? 'bubble' : null;
        this.onExpand?.();
        this.expandTarget = null;
        this._setState('expanded');
    }

    collapse() {
        if (this._state !== 'compact')
            this._setState('compact');
    }

    _setState(state) {
        if (state === this._state)
            return;
        const prev = this._state;
        this._state = state;
        // пузырёк втягивается сразу, иначе он на миг торчит сбоку от растущей капли
        if (state !== 'compact' && this._b.value > 0.3) {
            this._b.value = 0.3;
            this._b.velocity = 0;
        }
        if (prev === 'compact') {
            this._clearTimeout('peek');
            this._clearTimeout('flash');
            this._flashText = null;
        }
        if (state === 'compact' && this.hover && !this._settings.get_boolean('expand-on-hover'))
            this._addTimeout('peek', PEEK_DELAY, () => this._state === 'compact' && this.hover && this._setPeek(true));
        // курсор уже на капле, а событие закончилось — раскрываемся, как при обычном наведении
        if (state === 'compact' && this.hover && (prev === 'activity' || prev === 'hud') &&
            this._settings.get_boolean('expand-on-hover') && !this.locked)
            this._addTimeout('hover-expand', this._expandDelay(), () => this.hover && this._state === 'compact' && this.expand());
        const layer = n => this[`_${n}`];
        for (const name of LAYERS) {
            if (name === state)
                this._fadeIn(layer(name));
            else if (name === prev)
                this._fadeOut(layer(name));
        }
        this._watchOutsideClicks(state === 'expanded');
        if (state !== 'expanded')
            this.releaseKeyboard();
        this.emit('state-changed', state);
        this._kick();
    }

    // проявление с лёгким увеличением → содержимое «всплывает» из капли
    _fadeIn(layer) {
        layer.remove_all_transitions();
        layer.visible = true;
        // возвращаемся в свёрнутый вид — бегущую строку убираем без анимации, капля ещё не видна
        if (layer === this._compact && this._center.child === this._marquee && !this.hover)
            this._setPeek(false, true);
        layer.set_pivot_point(0.5, 0);
        if (layer === this._expanded) {
            // раскрытая капля проявляется по мере роста формы (см. _apply), чтобы
            // содержимое не показывалось обрезанным, пока вырез ещё узкий
            this._opening = true;
            layer.opacity = 0;
            layer.scale_x = layer.scale_y = 1;
            return;
        }
        // только прозрачность: если ещё и масштабировать, надписи заметно «едут»
        layer.opacity = 0;
        layer.scale_x = layer.scale_y = 1;
        layer.ease({
            opacity: 255,
            delay: 90,
            duration: 260,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _fadeOut(layer) {
        if (layer === this._expanded)
            this._opening = false;
        layer.remove_all_transitions();
        layer.set_pivot_point(0.5, 0);
        layer.ease({
            opacity: 0,
            // свёрнутое содержимое уходит быстрее, чтобы не мелькать внутри растущей капли
            duration: layer === this._compact ? 80 : 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this[`_${this._state}`] !== layer)
                    layer.visible = false;
            },
        });
    }

    // ------------------------------------------------------------------ «подглядывание»

    /**
     * Тонкая «полоса» с текстом прямо в свёрнутом вырезе (без роста вниз) на несколько секунд —
     * например, новый трек, пока вы работаете в приложении.
     */
    flashText(text, ms = 3500) {
        if (!this._started || this._state !== 'compact' || !text)
            return false;
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: flash ${text}`);
        this._flashText = text;
        this._setPeek(true, false, text);
        this._addTimeout('flash', ms, () => {
            this._flashText = null;
            if (this._state === 'compact' && !(this.hover && !this._settings.get_boolean('expand-on-hover')))
                this._setPeek(false);
        });
        return true;
    }

    _setPeek(on, silent = false, override = null) {
        const text = on ? override ?? this.peekProvider?.() : null;
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: peek on=${on} text=${text} state=${this._state}`);
        const next = text ? this._marquee : this._clockLabel;
        if (this._center.child === next) {
            if (text)
                this._marqueeLabel.text = text;
            return;
        }
        this._marqueeLabel.remove_all_transitions();
        this._marqueeLabel.translation_x = 0;
        if (text)
            this._marqueeLabel.text = text;
        // капля не видна в свёрнутом виде (раскрыта/событие) — меняем молча, без анимации
        if (this._state !== 'compact' || silent) {
            this._center.remove_all_transitions();
            this._center.opacity = 255;
            next.opacity = 255;
            this._center.set_child(next);
            return;
        }
        // плавная смена: старое гаснет, затем новое проявляется (без пустого кадра)
        const swap = () => {
            next.opacity = 255;
            this._center.set_child(next);
            this._center.ease({opacity: 255, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            if (text)
                this._addTimeout('marquee', 700, () => this._scrollMarquee());
            this._kick();
            // размер нового содержимого известен только после раскладки — пересчитаем ещё раз
            this._addTimeout('peek-relayout', 60, () => this._kick());
        };
        this._center.remove_all_transitions();
        this._center.ease({opacity: 0, duration: 90, mode: Clutter.AnimationMode.EASE_IN_QUAD, onComplete: swap});
    }

    /** Бегущая строка: если текст длиннее окна — медленно уезжает влево и возвращается. */
    _scrollMarquee() {
        if (this._center.child !== this._marquee)
            return;
        const [, natural] = this._marqueeLabel.get_preferred_width(-1);
        const over = natural - this._marquee.width;
        if (over <= 4)
            return;
        const label = this._marqueeLabel;
        label.ease({
            translation_x: -over,
            duration: over * 28,
            mode: Clutter.AnimationMode.LINEAR,
            onComplete: () => this._addTimeout('marquee', 1200, () => {
                label.ease({
                    translation_x: 0, duration: 380, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => this._addTimeout('marquee', 1500, () => this._scrollMarquee()),
                });
            }),
        });
    }

    // ------------------------------------------------------------------ геометрия

    /** Естественный размер: высота считается для реальной ширины (важно для сеток с переносом). */
    _natural(actor) {
        const [, w] = actor.get_preferred_width(-1);
        const [, h] = actor.get_preferred_height(w);
        return [w, h];
    }

    _monitor() {
        return Main.layoutManager.primaryMonitor;
    }

    _targetSize() {
        const mon = this._monitor();
        const maxW = mon ? mon.width - 2 * FILLET - 40 : 1200;
        const fit = actor => this._natural(actor);
        switch (this._state) {
        case 'expanded': {
            const [w, h0] = fit(this._expanded);
            const h = h0 + (this._floating() ? 4 : 0);
            const [tw] = this._tabsActor ? fit(this._tabsActor) : [0];
            return [Math.min(Math.max(w, tw + 40, 360), maxW), Math.max(h, this._panel + 60)];
        }
        case 'activity': {
            const [w, h] = fit(this._activity);
            return [Math.min(Math.max(w + 22, 220), maxW), Math.max(this._panel, h)];
        }
        case 'hud':
            return [Math.max(fit(this._hud)[0] + 8, 300), this._panel];
        case 'drop': {
            const [w, h] = fit(this._drop);
            return [Math.max(w + 40, 380), this._panel + h + 18];
        }
        default: {
            const [w] = fit(this._compact);
            const grow = this.hover && this._center.child !== this._marquee ? HOVER_GROW : 0;
            return [Math.max(w + COMPACT_PAD, this._settings.get_int('notch-width')) + grow, this._panel];
        }
        }
    }

    _retarget() {
        const [w, h] = this._targetSize();
        this._w.target = w;
        this._h.target = h;
        // растёт — с лёгким «перелётом», как капля; сжимается — без проскока меньше размера
        for (const sp of [this._w, this._h])
            sp.damping = sp.target < sp.value - 0.5 ? 2 * Math.sqrt(sp.stiffness) * 1.05 : sp.baseDamping;
        this._m.target = h > this._panel + 2 ? 1 : 0;
        this._t.target = this._state === 'expanded' && this._tabsActor ? 1 : 0;
        this._b.target = this._state === 'compact' && this._bubble.child ? 1 : 0;
        for (const sp of [this._t, this._b])
            sp.damping = sp.target < sp.value - 0.001 ? 2 * Math.sqrt(sp.stiffness) * 1.05 : sp.baseDamping;
        // пузырёк — только если разрешено показывать события рядом с музыкой/таймером
        if (!this._settings.get_boolean('show-bubble'))
            this._b.target = 0;
    }

    _expandDelay() {
        return this._settings.get_int('expand-delay') || HOVER_EXPAND_DELAY;
    }

    /** Скорость анимации из настроек: жёсткость растёт как квадрат, затухание — линейно (характер тот же). */
    _applySpeed() {
        const f = {slow: 0.75, normal: 1, fast: 1.35, instant: 2}[this._settings.get_string('animation-speed')] ?? 1;
        const pairs = [[this._w, SPRING_W], [this._h, SPRING_H], [this._m, SPRING_M], [this._t, SPRING_T], [this._b, SPRING_B]];
        this._speed = f;
        for (const [sp, base] of pairs) {
            sp.stiffness = base.stiffness * f * f;
            sp.baseDamping = base.damping * f;
            sp.damping = sp.baseDamping;
        }
    }

    /** Размытие под «стеклом»: только в раскрытом виде, в покое и не при низком заряде. */
    _syncGlass() {
        const m = Math.max(0, Math.min(1, this._m.value));
        // жидкое стекло ведёт форму и при сворачивании, пока капля не станет узкой, и гаснет вместе с ней
        const live = this._state === 'expanded' || (this._liquid && m > 0.04);
        const want = live && !this.lowPower &&
            this._settings.get_string('finish') === 'glass' && this._settings.get_boolean('glass-blur');
        if (!want) {
            this._glass.hide();
            return;
        }
        const W = this._w.value, H = this._h.value;
        const island = this._floating();
        let r, top;
        if (island) {
            // остров (shape.js islandPath): отступ 3 сверху, скруглён со всех сторон, стекло — целиком
            const h = H - 3, pill = Math.min(h, W) / 2;
            r = Math.max(0, Math.min(pill + (EXPANDED_RADIUS - pill) * m, h / 2, W / 2));
            top = 3;
        } else {
            // радиус — ровно как у формы выреза (notchPath), иначе у углов стекло и капля расходятся
            const ear = Math.min(FILLET, 8 + 6 * m, H / 2);
            r = Math.max(0, Math.min(10 + (EXPANDED_RADIUS - 10) * m, (H - ear) / 1.2, W / 2));
            // выше уровня стекла вырез непрозрачно-чёрный — размывать там нечего
            top = Math.max(0, H * this._glassLevel(H) - 8);
        }
        this._glassAlpha = this._state === 'expanded' ? 1 : m;
        if (this._liquid)
            this._glass.show(this._monitor(), this._islandX ?? 0, this._ox, top, W, H, r, this._glassAlpha,
                this._tabsGeo ? {x: this._tabsGeo.x, y: this._tabsGeo.y, w: this._tabsGeo.w, h: this._tabsGeo.h,
                    alpha: this._tabsGeo.alpha * this._glassAlpha} : null, island);
        else if (!island)
            this._glass.show(this._ox, top, W, H, r);
        else
            this._glass.hide();
    }

    /**
     * Где у выреза чёрное переходит в стекло (доля высоты). У «прозрачного» жидкого стекла чёрная только
     * полоса у края экрана (высота панели), как у Apple; иначе — по настройке «Уровень стекла».
     */
    _glassLevel(H) {
        const level = this._settings.get_int('glass-level') / 100;
        if (this._liquid && this._settings.get_boolean('glass-blur') && this._settings.get_string('glass-style') !== 'frosted')
            return Math.min(level, (this._panel + 6) / Math.max(1, H));
        return level;
    }

    _bubbleSize() {
        return this._panel - 4;
    }

    /** Сколько места справа (и, для симметрии, слева) занимает пузырёк сейчас. */
    _bubbleExtra() {
        return Math.max(0, this._b.value) * (this._bubbleSize() + BUBBLE_GAP);
    }

    /** Пересчитать цель и разбудить анимацию. `snap` — без анимации (при старте). */
    _kick(snap = false) {
        if (!this._w || !this._started || !this.get_stage())
            return;
        this._retarget();
        if (snap) {
            for (const s of [this._w, this._h, this._m, this._t, this._b])
                s.snap();
            this._apply();
            return;
        }
        this._animator.start();
    }

    _frame(dt) {
        const t0 = GLib.get_monotonic_time();
        // цель пересчитывается каждый кадр: содержимое могло измениться (текст, картинка)
        this._retarget();
        const t1 = GLib.get_monotonic_time();
        for (const s of [this._w, this._h, this._m, this._t, this._b])
            s.step(dt);
        this._apply();
        const t2 = GLib.get_monotonic_time();
        const busy = ![this._w, this._h, this._m, this._t, this._b].every(s => s.settled);
        // размытие гасим только при заметном движении: мелкие подстройки (цифры в «Системе»)
        // не должны заставлять стекло мигать
        const big = Math.abs(this._w.target - this._w.value) > 8 || Math.abs(this._h.target - this._h.value) > 8 ||
            !this._m.settled || this._state !== 'expanded';
        // жидкое стекло фиксированного размера — его можно не гасить и во время движения
        if (busy && big && !this._liquid)
            this._glass.hide();
        else
            this._syncGlass();
        if (GLib.getenv('DROPLET_DEBUG')) {
            const st = this._dbgFrames ??= {n: 0, maxDt: 0, ret: 0, app: 0, slow: 0};
            st.n++;
            st.maxDt = Math.max(st.maxDt, dt);
            st.ret += t1 - t0;
            st.app += t2 - t1;
            if (dt > 0.034)
                st.slow++;
            if (!busy) {
                log(`droplet: anim frames=${st.n} slow=${st.slow} maxDt=${Math.round(st.maxDt * 1000)}ms retarget=${Math.round(st.ret / st.n)}us apply=${Math.round(st.app / st.n)}us paint=${Math.round((st.paint ?? 0) / st.n)}us px=${st.px}`);
                this._dbgFrames = null;
            }
        }
        return busy;
    }

    /** Форма «остров» (парит) или «вырез» (прилегает к краю экрана). */
    _floating() {
        return this._settings.get_string('shape') === 'island';
    }

    _tabsGeometry(W, H) {
        if (!this._tabsActor)
            return null;
        const t = Math.max(0, this._t.value);
        if (t <= 0.001)
            return null;
        const [tw, th] = this._natural(this._tabsActor);
        // капелька выходит из-под капли и отрывается вниз
        const y = H - th + (th + TABS_GAP) * t;
        const w = tw * Math.min(1, 0.55 + 0.45 * t);
        // форма пилюли гаснет, пока она ещё внутри выреза: иначе серое «привидение» поверх капли
        const alpha = Math.max(0, Math.min(1, (t - 0.3) / 0.45));
        return {x: this._ox + (W - w) / 2, y, w, h: th, tw, alpha};
    }

    _apply() {
        const mon = this._monitor();
        if (!mon)
            return;
        const W = Math.max(1, this._w.value);
        const H = Math.max(1, this._h.value);
        if (!Number.isFinite(W) || !Number.isFinite(H)) {
            if (GLib.getenv('DROPLET_DEBUG'))
                log(`droplet: NaN size w=${this._w.value} h=${this._h.value} targets=${this._w.target},${this._h.target}`);
            for (const sp of [this._w, this._h])
                if (!Number.isFinite(sp.value) || !Number.isFinite(sp.target)) {
                    sp.value = sp.target = Number.isFinite(sp.target) ? sp.target : this._panel;
                    sp.velocity = 0;
                }
            return;
        }
        this._ox = FILLET + this._bubbleExtra();
        const tabs = this._tabsGeometry(W, H);
        this._tabsGeo = tabs;
        const totalW = Math.round(W + 2 * this._ox);
        // в покое в свёрнутом виде — ровно высота панели, чтобы не перекрывать окна под ней
        const moving = !(this._h.settled && this._m.settled) || this._m.value > 0.01;
        const extra = tabs ? Math.max(0, tabs.y + tabs.h - H) + 4 : 0;
        const totalH = Math.round(H + Math.max(moving ? WOBBLE_ROOM : 0, extra));
        const islandX = Math.round(mon.x + (mon.width - totalW) / 2);
        // центр экрана в координатах капли: содержимое ставим от него, а не от текущей ширины,
        // иначе два округления (капли и содержимого) каждый кадр расходятся и надписи дрожат на пиксель
        const cx = mon.x + mon.width / 2 - islandX;
        if (tabs) {
            // форма пилюли и её кнопки — от одной и той же целой точки, иначе они расходятся на пиксель-два
            const left = Math.round(cx - tabs.tw / 2);
            tabs.y = Math.round(tabs.y);
            tabs.left = left;
            tabs.x = left + (tabs.tw - tabs.w) / 2;
        }
        this._islandX = islandX;
        this.set_position(islandX, mon.y);
        this.set_size(totalW, totalH);
        this._bg.set_size(totalW, totalH);
        this._bg.queue_repaint();

        const place = (layer, y) => {
            if (!layer.visible)
                return;
            const [lw, lh] = this._natural(layer);
            layer.set_position(Math.round(cx - lw / 2), Math.round(y(lh)));
        };
        place(this._compact, lh => (this._panel - lh) / 2);
        // по конечной высоте: пока капля растёт, событие не «сползает» вниз
        place(this._activity, lh => Math.max(0, (Math.max(this._panel, this._h.target) - lh) / 2));
        place(this._hud, lh => (this._panel - lh) / 2);
        place(this._drop, () => this._panel + 4);
        place(this._expanded, () => (this._floating() ? 4 : 0));
        this._content.set_position(0, 0);
        this._content.set_size(totalW, totalH);
        this._content.set_clip(this._ox, 0, W, H);
        if (this._opening) {
            const fit = Math.min(W / Math.max(1, this._w.target), H / Math.max(1, this._h.target));
            const k = Math.max(0, Math.min(1, (fit - 0.62) / 0.34));
            const e = k * k * (3 - 2 * k);
            this._expanded.opacity = Math.round(255 * e);
            if (this._state !== 'expanded' || e >= 1)
                this._opening = false;
        }

        // пузырёк: выплывает из правого края выреза
        const b = Math.max(0, Math.min(1.2, this._b.value));
        const bs = this._bubbleSize();
        this._bubbleGeo = b > 0.01 ? {
            cx: this._ox + W - bs / 2 + (bs + BUBBLE_GAP) * b,
            cy: this._panel / 2,
            r: bs / 2 * Math.min(1, 0.4 + 0.6 * b),
        } : null;
        if (this._bubbleGeo) {
            this._bubble.visible = true;
            this._bubble.opacity = Math.round(255 * Math.max(0, Math.min(1, (b - 0.5) * 2)));
            this._bubble.set_size(bs, bs);
            this._bubble.set_position(Math.round(this._bubbleGeo.cx - bs / 2), Math.round(this._bubbleGeo.cy - bs / 2));
        } else {
            this._bubble.visible = false;
        }

        if (tabs && GLib.getenv('DROPLET_DEBUG')) {
            const y = Math.round(tabs.y + tabs.h / 2), x0 = Math.round(mon.x + (mon.width - totalW) / 2 + this._ox + (W - tabs.tw) / 2);
            const key = `${x0},${y},${Math.round(tabs.tw)}`;
            if (key !== this._dbgTabs && this._t.settled && this._h.settled) {
                this._dbgTabs = key;
                log(`droplet: tabs x=${x0} y=${y} w=${Math.round(tabs.tw)}`);
            }
        }
        if (this._tabsActor) {
            if (tabs) {
                // пилюля навигации проявляется вместе со своей формой, а не раньше неё
                const tt = Math.max(0, Math.min(1, (this._t.value - 0.55) / 0.4));
                this._tabsActor.opacity = Math.round(255 * tt);
                this._tabsActor.visible = true;
                this._tabsActor.set_position(tabs.left, tabs.y);
            } else {
                this._tabsActor.visible = false;
            }
        }
    }

    _repaint(area) {
        const t0 = GLib.get_monotonic_time();
        const [width, height] = area.get_surface_size();
        const cr = area.get_context();
        // лёгкое «провисание» края в движении — едва заметное, чтобы не казалось рывком
        // под жидким стеклом край не провисает: его нижняя граница прямая, иначе они разойдутся
        const wobble = this._glass?._on && this._liquid ? 0 : Math.max(-3, Math.min(3, this._h.velocity * 0.005));
        try {
            drawDroplet(cr, {
                width,
                height: Math.min(height, Math.max(1, this._h.value)),
                fillet: this._ox ?? FILLET,
                ears: FILLET,
                bubble: this._bubbleGeo,
                panel: this._panel,
                morph: this._m.value,
                radius: EXPANDED_RADIUS,
                wobble,
                tabs: this._tabsGeo,
                floating: this._floating(),
                finish: this.lowPower ? 'black' : this._settings.get_string('finish'),
                // под жидким стеклом заливка почти прозрачная — цвет и тонировку даёт шейдер
                // под жидким стеклом заливки почти нет: у «прозрачного» — совсем, у «матового» — лёгкая дымка
                glassAlpha: this._liquid && this._settings.get_boolean('glass-blur')
                    ? (this._settings.get_string('glass-style') === 'frosted' ? 0.12 : 0.0) : 0.62,
                // пилюля навигации тоже из жидкого стекла — серую заливку почти убираем
                tabsGlass: Boolean(this._liquid && this._glass._on),
                // остров с жидким стеклом — без чёрного верха (0); вырез — чёрная полоса у края экрана
                glassLevel: this._floating() && this._liquid && this._settings.get_boolean('glass-blur') ? 0 : this._glassLevel(this._h.value),
                outline: this._settings.get_boolean('outline'),
                color: [0, 0, 0, 1],
            });
        } catch (e) {
            // поверхность ещё не готова (например, нулевой размер в момент перестройки)
            if (GLib.getenv('DROPLET_DEBUG'))
                log(`droplet: repaint ${width}x${height} w=${this._w.value} h=${this._h.value}: ${e.message}`);
        }
        cr.$dispose();
        if (GLib.getenv('DROPLET_DEBUG') && this._dbgFrames) {
            this._dbgFrames.paint = (this._dbgFrames.paint ?? 0) + GLib.get_monotonic_time() - t0;
            this._dbgFrames.px = Math.max(this._dbgFrames.px ?? 0, width * height);
        }
    }

    // ------------------------------------------------------------------ жесты

    _onHover() {
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: hover=${this.hover} state=${this._state}`);
        this._clearTimeout('collapse');
        this._clearTimeout('peek');
        if (this.hover) {
            if ((this._state === 'activity' || this._state === 'hud') &&
                this._settings.get_boolean('expand-on-hover') && !this.locked) {
                // курсор пришёл, пока идёт событие, — раскрываемся сразу, без сжатия в свёрнутую
                this._addTimeout('hover-expand', this._expandDelay(), () => this.hover && this._state !== 'expanded' && this.expand());
            } else if (this._state === 'compact') {
                // как в Droppy: наведение открывает каплю; без этой настройки — бегущая строка
                if (this._settings.get_boolean('expand-on-hover') && !this.locked)
                    this._addTimeout('hover-expand', this._expandDelay(), () => this.hover && this._state === 'compact' && this.expand());
                else
                    this._addTimeout('peek', PEEK_DELAY, () => this._state === 'compact' && this.hover && this._setPeek(true));
            }
        } else {
            this._clearTimeout('hover-expand');
            if (!this._flashText)
                this._setPeek(false);
            if (this._state === 'expanded')
                this._watchLeave();
        }
        this._kick();
    }

    /**
     * Курсор ушёл с раскрытой капли. Сворачиваем, только если он действительно отошёл:
     * при смене вкладки капля меняет размер и может «уехать» из-под курсора — это не уход.
     */
    /**
     * Вкладку только что переключили: капля меняет размер и может «уехать» из-под курсора.
     * Пока курсор стоит на месте, это не уход.
     */
    noteContentResize() {
        this._resizeAt = GLib.get_monotonic_time();
        this._resizePointer = global.get_pointer().slice(0, 2);
    }

    _pointerStill() {
        if (!this._resizePointer)
            return false;
        const [px, py] = global.get_pointer();
        const [rx, ry] = this._resizePointer;
        return Math.hypot(px - rx, py - ry) < 40;
    }

    _watchLeave() {
        const MARGIN = 70;
        let away = 0;
        this._addTimeout('collapse', 120, function tick() {
            if (this._state !== 'expanded' || this.hover)
                return;
            const [px, py] = global.get_pointer();
            const [ax, ay] = this.get_transformed_position();
            const [aw, ah] = this.get_size();
            const near = (px > ax - MARGIN && px < ax + aw + MARGIN && py < ay + ah + MARGIN) || this._pointerStill();
            away = near ? 0 : away + 120;
            if (away >= COLLAPSE_DELAY && !this._holdOpen && !this._grab)
                this.collapse();
            else
                this._addTimeout('collapse', 120, tick.bind(this));
        }.bind(this));
    }

    /** Пока открыто меню виджета или идёт перетаскивание, капля не сворачивается. */
    holdOpen(hold) {
        this._holdOpen = hold;
        if (!hold && !this.hover && this._state === 'expanded')
            this._watchLeave();
    }

    /** Клавиатура для полей ввода (заметки): GNOME отдаёт её только при модальном захвате. */
    grabKeyboard(focusActor) {
        if (!this._grab) {
            this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.NORMAL});
        }
        focusActor?.grab_key_focus();
    }

    releaseKeyboard() {
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
    }

    _onClick(event) {
        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            if (this.locked)
                return Clutter.EVENT_STOP;
            this.collapse();
            Main.panel.statusArea.dateMenu?.menu.toggle();
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        if (this._state === 'activity' && this._activityOnClick) {
            const fn = this._activityOnClick;
            this.collapse();
            fn();
        } else if (this._state !== 'expanded') {
            this.expand();
        }
        return Clutter.EVENT_STOP;
    }

    _onKey(event) {
        if (event.get_key_symbol() === Clutter.KEY_Escape && this._state === 'expanded') {
            this.collapse();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /**
     * Листание страниц (Главная · Полка · Виджеты): тачпад — один горизонтальный жест = одна страница,
     * колёсико — один щелчок = одна страница. GNOME к каждому плавному жесту добавляет ещё и
     * «искусственные» пошаговые события — их пропускаем, иначе страница перелистывалась дважды,
     * то вперёд, то назад.
     */
    _pageScroll(event) {
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_STOP;
        const now = GLib.get_monotonic_time();
        const dir = event.get_scroll_direction();
        const source = event.get_scroll_source?.() ?? Clutter.ScrollSource.UNKNOWN;
        const step = d => {
            this.onSwipe?.(d);
            this._swipeAt = now;
        };
        if (dir !== Clutter.ScrollDirection.SMOOTH) {
            // настоящий щелчок колёсика (мышь без плавной прокрутки)
            if (now - (this._swipeAt ?? 0) < 180e3)
                return Clutter.EVENT_STOP;
            const d = {[Clutter.ScrollDirection.DOWN]: 1, [Clutter.ScrollDirection.RIGHT]: 1,
                [Clutter.ScrollDirection.UP]: -1, [Clutter.ScrollDirection.LEFT]: -1}[dir];
            if (d)
                step(d);
            return Clutter.EVENT_STOP;
        }
        const [dx, dy] = event.get_scroll_delta();
        const finished = (event.get_scroll_finish_flags?.() ?? 0) !== 0;
        if (GLib.getenv('DROPLET_DEBUG'))
            log(`droplet: scroll src=${source} dx=${dx.toFixed(2)} dy=${dy.toFixed(2)} fin=${finished} acc=${(this._gesture ?? 0).toFixed(2)} done=${this._gestureDone}`);
        if (source === Clutter.ScrollSource.WHEEL) {
            // плавное колёсико: около 1.0 на щелчок
            this._wheel = (this._wheel ?? 0) + (Math.abs(dy) >= Math.abs(dx) ? dy : dx);
            if (Math.abs(this._wheel) >= 0.9 && now - (this._swipeAt ?? 0) > 180e3) {
                step(Math.sign(this._wheel));
                this._wheel = 0;
            }
            return Clutter.EVENT_STOP;
        }
        // тачпад: копим горизонтальное смещение жеста; одна страница, пока пальцы не отпущены
        if (now - (this._gestureAt ?? 0) > 300e3) {
            this._gesture = 0;
            this._gestureDone = false;
        }
        this._gestureAt = now;
        if (!this._gestureDone && Math.abs(dx) >= Math.abs(dy) * 0.8) {
            this._gesture = (this._gesture ?? 0) + dx;
            if (Math.abs(this._gesture) >= 1.6) {
                step(Math.sign(this._gesture));
                this._gestureDone = true;
            }
        }
        if (finished) {
            this._gesture = 0;
            this._gestureDone = false;
            this._gestureAt = 0;
        }
        // вертикальный жест — содержимому страницы (списки), горизонтальный — себе
        return Math.abs(dx) >= Math.abs(dy) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
    }

    _onScroll(event) {
        if (this._state === 'expanded')
            return this._pageScroll(event);
        const dir = event.get_scroll_direction();
        let delta = 0;
        if (dir === Clutter.ScrollDirection.UP)
            delta = 1;
        else if (dir === Clutter.ScrollDirection.DOWN)
            delta = -1;
        else if (dir === Clutter.ScrollDirection.SMOOTH)
            delta = -event.get_scroll_delta()[1];
        if (delta && this.onScroll)
            this.onScroll(delta);
        return Clutter.EVENT_STOP;
    }

    _watchOutsideClicks(on) {
        if (on && !this._stageId) {
            this._stageId = global.stage.connect('captured-event', (_s, e) => {
                const t = e.type();
                if (t !== Clutter.EventType.BUTTON_PRESS && t !== Clutter.EventType.TOUCH_BEGIN)
                    return Clutter.EVENT_PROPAGATE;
                // в новых GNOME у события нет get_source(); актёра под курсором даёт сцена
                const src = global.stage.get_event_actor?.(e) ?? e.get_source?.() ?? null;
                if (GLib.getenv('DROPLET_DEBUG'))
                    log(`droplet: press on ${src} at ${e.get_coords()} island=${this.get_transformed_position()} size=${this.get_size()}`);
                if (!this._holdOpen && src && !this.contains(src))
                    this.collapse();
                return Clutter.EVENT_PROPAGATE;
            });
        } else if (!on && this._stageId) {
            global.stage.disconnect(this._stageId);
            this._stageId = 0;
        }
    }

    // ------------------------------------------------------------------ служебное

    _addTimeout(key, ms, fn) {
        this._clearTimeout(key);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(key);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.set(key, id);
    }

    _clearTimeout(key) {
        const id = this._timeouts.get(key);
        if (id)
            GLib.source_remove(id);
        this._timeouts.delete(key);
    }

    _onDestroy() {
        for (const id of this._timeouts.values())
            GLib.source_remove(id);
        this._timeouts.clear();
        this.releaseKeyboard();
        this._watchOutsideClicks(false);
        this._settings.disconnectObject(this);
        this._animator?.destroy();
        this._animator = null;
        this._iface?.disconnectObject(this);
        this._iface = null;
        this._clock = null;
    }
});
