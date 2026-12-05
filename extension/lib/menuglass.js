// Жидкое стекло под меню быстрых настроек GNOME (как у Apple в Пункте управления).
//
// Родной серый фон меню делается почти прозрачным (класс на uiGroup + стиль в stylesheet.css),
// а под меню подкладывается то же жидкое стекло, что и под каплей: размытые окна и обои, линза у края,
// кромка. Элементы меню (переключатели, ползунки, кнопки) перекрашены в стиле капли — тоже в stylesheet.css.
//
// Открытие — как у капли: стекло «вытекает» из пилюли со значками (Wi-Fi, звук, батарея) в правом углу
// панели и разрастается до размера меню на тех же пружинах, что и остров; содержимое, как в острове,
// открывается внутри растущей формы и проявляется к концу.
// Закрытие — обратно: содержимое гаснет, капля втягивается в значки. Для этого у всплывающей рамки
// меню (BoxPointer) подменяются open/close: родная анимация (сдвиг и проявление) отключается.

import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';

import {LiquidGlass} from './liquid.js';
import {Animator, Spring} from './spring.js';

// те же пружины, что у острова: ширина чуть быстрее высоты — форма «вытекает», как капля
const SPRING_W = {stiffness: 190, damping: 22.5};
const SPRING_H = {stiffness: 165, damping: 20.5};

const clamp01 = v => Math.min(1, Math.max(0, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => {
    const t = clamp01((v - a) / (b - a));
    return t * t * (3 - 2 * t);
};

export class MenuGlass {
    constructor(settings) {
        this._settings = settings;
        this._qs = Main.panel.statusArea.quickSettings;
        if (!this._qs?.menu?._boxPointer)
            return;
        this._menu = this._qs.menu;
        this._bp = this._menu._boxPointer;
        this._box = this._menu.box;   // .popup-menu-content.quick-settings
        this._sw = new Spring(0, SPRING_W);   // 0…100: ширина от пилюли значков до меню
        this._sh = new Spring(0, SPRING_H);   // 0…100: высота
        this._applySpeed();
        this._settings.connectObject('changed::glass-menus', () => this._sync(),
            'changed::animation-speed', () => this._applySpeed(), this);
        this._sync();
    }

    _sync() {
        const on = this._settings.get_boolean('glass-menus');
        if (on && !this._glass) {
            // стекло — в uiGroup под меню; рамка меню бывает внутри обёртки (GNOME 51), берём её предка в uiGroup
            const ui = Main.layoutManager.uiGroup;
            let below = this._bp;
            while (below && below.get_parent() !== ui)
                below = below.get_parent();
            this._glass = new LiquidGlass(ui, below ?? null, this._settings, {follow: true});
            // часы кадров — от всегда видимого слоя: у самого меню их нет, пока оно (и его обёртка) скрыто
            this._anim = new Animator(Main.layoutManager.uiGroup, dt => this._frame(dt));
            Main.layoutManager.uiGroup.add_style_class_name('droplet-glass-menus');
            // стиль элементов — на всю рамку меню (в ней и сетка, и раскрытые списки Wi-Fi/Bluetooth)
            this._markTree();
            this._patch();
            // меню меняет размер (раскрылся список Wi-Fi и т. п.) — стекло за ним
            this._box.connectObject('notify::allocation', () => this._follow(), this);
            if (this._menu.isOpen) {
                this._shown = true;
                this._setTarget(100, true);
                this._follow();
            }
        } else if (!on && this._glass) {
            this._teardown();
        }
    }

    /**
     * Метка стиля для элементов меню. Вложенные CSS-селекторы St не проходят через обычные
     * Clutter.Actor (а раскрытые списки Wi-Fi/Bluetooth лежат именно в таком слое), поэтому класс
     * ставится на каждый St-виджет, у которого родитель — не St-виджет (начало своей «цепочки» стилей).
     */
    _markTree() {
        this._marked ??= new Set();
        const walk = (a, parentIsSt) => {
            const isSt = a instanceof St.Widget;
            if (isSt && !parentIsSt && !this._marked.has(a)) {
                a.add_style_class_name('droplet-glass-qs');
                this._marked.add(a);
            }
            for (const c of a.get_children())
                walk(c, isSt);
        };
        // у быстрых настроек списки лежат не в рамке меню, а рядом, в общей обёртке (menu.actor)
        const root = this._menu.actor && this._menu.actor !== Main.layoutManager.uiGroup ? this._menu.actor : this._bp;
        walk(root, false);
        if (!root.contains(this._bp))
            walk(this._bp, false);
    }

    _patch() {
        const bp = this._bp;
        const proto = BoxPointer.BoxPointer.prototype;
        this._protoOpen = proto.open;
        this._protoClose = proto.close;
        bp.open = (animate, onComplete) => this._open(animate, onComplete);
        bp.close = (animate, onComplete) => this._close(animate, onComplete);
    }

    _unpatch() {
        // свои методы на экземпляре убираются — снова работают родные из прототипа
        if (!this._bp)
            return;
        delete this._bp.open;
        delete this._bp.close;
    }

    /** Скорость — из той же настройки, что у острова. */
    _applySpeed() {
        const f = {slow: 0.75, normal: 1, fast: 1.35, instant: 2}[this._settings.get_string('animation-speed')] ?? 1;
        for (const [sp, base] of [[this._sw, SPRING_W], [this._sh, SPRING_H]]) {
            sp.stiffness = base.stiffness * f * f;
            sp.baseDamping = base.damping * f;
            sp.damping = sp.baseDamping;
        }
    }

    _setTarget(v, snap = false) {
        for (const sp of [this._sw, this._sh]) {
            sp.target = v;
            // как у острова: раскрытие с лёгким перелётом, сворачивание — без него
            sp.damping = v < sp.value ? 2 * Math.sqrt(sp.stiffness) * 1.05 : sp.baseDamping;
            if (snap)
                sp.snap();
        }
    }

    get _settled() {
        return this._sw.settled && this._sh.settled;
    }

    _open(animate, onComplete) {
        try {
            if (!this._shown) {   // открывается с нуля — капля растёт из значков
                for (const sp of [this._sw, this._sh]) {
                    sp.value = 0;
                    sp.velocity = 0;
                }
            }
            this._shown = true;
            this._closing = null;   // открыли посреди закрытия — закрытие отменяется, капля растёт обратно
            this._protoOpen.call(this._bp, BoxPointer.PopupAnimation.NONE, onComplete);
            this._markTree();   // в меню могли добавиться элементы (новые устройства, расширения)
            this._setTarget(100, !animate);
            this._frames = 0;
            this._frame(0);
            this._anim.start();
            this._guard();
        } catch (e) {
            // что бы ни сломалось в анимации — меню должно открыться как обычно
            logError(e, 'droplet: quick settings open');
            this._fail();
            if (!this._bp.visible)
                this._protoOpen.call(this._bp, animate, onComplete);
        }
    }

    _close(animate, onComplete) {
        const bp = this._bp;
        if (!bp.visible)
            return;
        try {
            if (!animate || !this._glass) {
                this._finishClose(onComplete);
                return;
            }
            this._mute(true);
            this._closing = onComplete ?? (() => {});
            this._setTarget(0);
            this._frames = 0;
            this._anim.start();
            this._guard();
        } catch (e) {
            logError(e, 'droplet: quick settings close');
            this._fail();
            this._protoClose.call(bp, animate, onComplete);
        }
    }

    /**
     * Не принимать щелчки и клавиши, пока меню закрывается (как родное закрытие). В GNOME 46–50 это
     * флаги-булевы, в GNOME 51 — объекты с полем enabled: их нельзя заменять, иначе меню больше не откроется.
     */
    _mute(on) {
        for (const k of ['_muteInput', '_muteKeys']) {
            const v = this._bp[k];
            if (v && typeof v === 'object')
                v.enabled = on;
            else if (typeof v === 'boolean')
                this._bp[k] = on;
        }
    }

    /**
     * Страховка: если кадры анимации не пошли (часы кадров не достались), меню не должно остаться
     * невидимым или «зависнуть» в закрытии — через 400 мс оно доводится до конца без анимации.
     */
    _guard() {
        if (this._guardId)
            GLib.source_remove(this._guardId);
        this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._guardId = 0;
            if (this._frames > 2)
                return GLib.SOURCE_REMOVE;
            log('droplet: quick settings animation got no frames, finishing without it');
            if (this._closing) {
                this._finishClose(this._closing);
            } else if (this._bp.visible) {
                this._setTarget(100, true);
                this._resetContent();
                this._follow();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Ошибка в анимации: вернуть меню в нормальный вид и дальше открывать его родной анимацией. */
    _fail() {
        this._closing = null;
        try {
            this._anim?.destroy();
        } catch (e) {}
        this._anim = null;
        try {
            this._resetContent();
            this._glass?.hide();
        } catch (e) {}
        this._unpatch();
    }

    _finishClose(onComplete) {
        this._closing = null;
        this._shown = false;
        this._setTarget(0, true);
        this._resetContent();
        this._glass?.hide();
        this._protoClose.call(this._bp, BoxPointer.PopupAnimation.NONE, onComplete);
    }

    _resetContent() {
        this._bp.remove_clip();
        this._bp.opacity = 255;
    }

    /** Прямоугольник пилюли со значками на панели (без прозрачной рамки кнопки). */
    _sourceRect() {
        const btn = this._qs;
        const [x, y] = btn.get_transformed_position();
        const [w, h] = btn.get_transformed_size();
        let inset = 0;
        try {
            inset = btn.get_theme_node().get_border_width(St.Side.TOP);
        } catch (e) {}
        return {x: x + inset, y: y + inset, w: Math.max(2, w - 2 * inset), h: Math.max(2, h - 2 * inset)};
    }

    /** Где меню на экране без нашего масштаба (рамка меню лежит в uiGroup, т. е. в экранных координатах). */
    _targetRect() {
        const a = this._bp.get_allocation_box();
        const p = this._box.apply_relative_transform_to_point(this._bp, new Graphene.Point3D({x: 0, y: 0, z: 0}));
        const [w, h] = this._box.get_size();
        let r = 36;
        try {
            r = this._box.get_theme_node().get_border_radius(St.Corner.TOPLEFT) || r;
        } catch (e) {}
        return {x: a.x1 + p.x, y: a.y1 + p.y, w, h, r, bx: a.x1, by: a.y1, bw: a.get_width(), bh: a.get_height()};
    }

    _frame(dt) {
        try {
            return this._step(dt);
        } catch (e) {
            logError(e, 'droplet: quick settings animation');
            const closing = this._closing;
            this._fail();
            if (closing)
                this._protoClose.call(this._bp, BoxPointer.PopupAnimation.NONE, closing);
            return false;
        }
    }

    _step(dt) {
        const bp = this._bp;
        this._frames = (this._frames ?? 0) + 1;
        if (!this._glass)
            return false;
        if (!bp.visible && !this._closing) {
            this._glass.hide();
            return false;
        }
        this._sw.step(dt);
        this._sh.step(dt);
        const pw = Math.max(0, this._sw.value / 100), ph = Math.max(0, this._sh.value / 100);

        if (this._closing && ((pw <= 0.03 && ph <= 0.03) || this._settled)) {
            this._finishClose(this._closing);
            return false;
        }
        if (!this._box.has_allocation()) {
            bp.opacity = 0;   // ещё не разложено — подождать кадр, не мигнуть меню целиком
            return true;
        }

        const s = this._sourceRect();
        const t = this._targetRect();
        // капля: из пилюли значков в прямоугольник меню; ширина и высота — на своих пружинах, как у острова
        const x = lerp(s.x, t.x, pw), w = Math.max(2, lerp(s.w, t.w, pw));
        const y = lerp(s.y, t.y, ph), h = Math.max(2, lerp(s.h, t.h, ph));
        const r = Math.min(lerp(s.h / 2, t.r, clamp01(Math.min(pw, ph))), w / 2, h / 2);
        const mon = Main.layoutManager.findMonitorForActor(bp) ?? Main.layoutManager.primaryMonitor;
        this._glass.show(mon, 0, x, y, w, y + h, r, clamp01(Math.max(pw, ph) * 5), null, true);

        // содержимое — как в острове: не масштабируется, а открывается внутри растущей формы
        // и проявляется, когда форма почти доросла (при закрытии — гаснет сразу)
        bp.set_clip(x - t.bx, y - t.by, w, h);
        const fit = Math.min(w / Math.max(1, t.w), h / Math.max(1, t.h));
        bp.opacity = Math.round(255 * smooth(0.62, 0.96, fit));

        if (!this._closing && this._sw.target === 100 && this._settled) {
            this._resetContent();
            return false;   // раскрылось — дальше стекло следует за меню по изменению размера
        }
        return true;
    }

    /** Меню открыто и не анимируется — стекло ровно по меню. */
    _follow() {
        if (!this._glass || !this._bp.visible || this._closing || !this._settled || this._sw.value < 100)
            return;
        const [x, y] = this._box.get_transformed_position();
        const [w, h] = this._box.get_transformed_size();
        if (w < 2 || h < 2)
            return;
        const t = this._targetRect();
        const mon = Main.layoutManager.findMonitorForActor(this._bp) ?? Main.layoutManager.primaryMonitor;
        this._glass.show(mon, 0, x, y, w, y + h, Math.min(t.r, w / 2, h / 2), this._bp.opacity / 255, null, true);
    }

    _teardown() {
        if (this._guardId)
            GLib.source_remove(this._guardId);
        this._guardId = 0;
        this._anim?.destroy();
        this._anim = null;
        this._box?.disconnectObject(this);
        if (this._bp && this._protoOpen) {
            this._unpatch();
            const closing = this._closing;
            this._closing = null;
            this._resetContent();
            if (closing)
                this._protoClose.call(this._bp, BoxPointer.PopupAnimation.NONE, closing);
        }
        Main.layoutManager.uiGroup.remove_style_class_name('droplet-glass-menus');
        for (const a of this._marked ?? []) {
            try {
                a.remove_style_class_name('droplet-glass-qs');
            } catch (e) {}
        }
        this._marked = null;
        this._glass?.destroy();
        this._glass = null;
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._teardown();
    }
}
