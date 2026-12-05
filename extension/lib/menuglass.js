// Жидкое стекло под меню быстрых настроек GNOME (как у Apple в Пункте управления).
//
// Родной серый фон меню делается почти прозрачным (класс на uiGroup + стиль в stylesheet.css),
// а под меню подкладывается то же жидкое стекло, что и под каплей: размытые окна и обои, линза у края,
// кромка. Элементы меню (переключатели, ползунки, кнопки) перекрашены в стиле капли — тоже в stylesheet.css.
//
// Открытие — как у капли: стекло «вытекает» из пилюли со значками (Wi-Fi, звук, батарея) в правом углу
// панели и на пружине разрастается до размера меню, а содержимое проявляется и растёт из той же точки.
// Закрытие — обратно: содержимое гаснет, капля втягивается в значки. Для этого у всплывающей рамки
// меню (BoxPointer) подменяются open/close: родная анимация (сдвиг и проявление) отключается.

import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';

import {LiquidGlass} from './liquid.js';
import {Animator, Spring} from './spring.js';

// открытие — с лёгким перелётом, как капля; закрытие — без перелёта и быстрее
const OPEN = {stiffness: 150, damping: 18};
const CLOSE = {stiffness: 300, damping: 35};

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
        this._spring = new Spring(0, OPEN);
        this._settings.connectObject('changed::glass-menus', () => this._sync(), this);
        this._sync();
    }

    _sync() {
        const on = this._settings.get_boolean('glass-menus');
        if (on && !this._glass) {
            this._glass = new LiquidGlass(Main.layoutManager.uiGroup, this._bp, this._settings, {follow: true});
            this._anim = new Animator(this._bp, dt => this._frame(dt));
            Main.layoutManager.uiGroup.add_style_class_name('droplet-glass-menus');
            // стиль элементов — на всю рамку меню (в ней и сетка, и раскрытые списки Wi-Fi/Bluetooth)
            this._markTree();
            this._patch();
            // меню меняет размер (раскрылся список Wi-Fi и т. п.) — стекло за ним
            this._box.connectObject('notify::allocation', () => this._follow(), this);
            if (this._menu.isOpen) {
                this._shown = true;
                this._spring.target = 100;
                this._spring.snap();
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
        delete this._bp.open;
        delete this._bp.close;
    }

    _open(animate, onComplete) {
        if (!this._shown) {   // открывается с нуля — капля растёт из значков
            this._spring.value = 0;
            this._spring.velocity = 0;
        }
        this._shown = true;
        this._markTree();   // в меню могли добавиться элементы (новые устройства, расширения)
        this._closing = null;   // открыли посреди закрытия — закрытие отменяется, капля растёт обратно
        this._protoOpen.call(this._bp, BoxPointer.PopupAnimation.NONE, onComplete);
        this._spring.stiffness = OPEN.stiffness;
        this._spring.damping = OPEN.damping;
        this._spring.target = 100;
        if (!animate)
            this._spring.snap();
        this._frame(0);
        this._anim.start();
    }

    _close(animate, onComplete) {
        const bp = this._bp;
        if (!bp.visible)
            return;
        if (!animate || !this._glass) {
            this._finishClose(onComplete);
            return;
        }
        bp._muteInput = true;
        bp._muteKeys = true;
        this._closing = onComplete ?? (() => {});
        this._spring.stiffness = CLOSE.stiffness;
        this._spring.damping = CLOSE.damping;
        this._spring.target = 0;
        this._anim.start();
    }

    _finishClose(onComplete) {
        this._closing = null;
        this._shown = false;
        this._spring.target = 0;
        this._spring.snap();
        this._resetContent();
        this._glass?.hide();
        this._protoClose.call(this._bp, BoxPointer.PopupAnimation.NONE, onComplete);
    }

    _resetContent() {
        this._bp.set_scale(1, 1);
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
        const bp = this._bp;
        if (!this._glass)
            return false;
        if (!bp.visible && !this._closing) {
            this._glass.hide();
            return false;
        }
        this._spring.step(dt);
        const p = this._spring.value / 100;   // пружина в 0…100: так её порог покоя незаметен

        if (this._closing && (p <= 0.02 || this._spring.settled)) {
            this._finishClose(this._closing);
            return false;
        }
        if (!this._box.has_allocation()) {
            bp.opacity = 0;   // ещё не разложено — подождать кадр, не мигнуть меню целиком
            return true;
        }

        const s = this._sourceRect();
        const t = this._targetRect();
        // капля: прямоугольник растёт из пилюли значков в прямоугольник меню (с перелётом пружины)
        const q = Math.max(0, p);
        const x = lerp(s.x, t.x, q), y = lerp(s.y, t.y, q);
        const w = Math.max(2, lerp(s.w, t.w, q)), h = Math.max(2, lerp(s.h, t.h, q));
        const r = Math.min(lerp(s.h / 2, t.r, clamp01(q)), w / 2, h / 2);
        const mon = Main.layoutManager.findMonitorForActor(bp) ?? Main.layoutManager.primaryMonitor;
        this._glass.show(mon, 0, x, y, w, y + h, r, clamp01(p * 3), null, true);

        // содержимое: растёт из той же точки и проявляется чуть позже стекла (а при закрытии гаснет раньше)
        if (t.bw > 0 && t.bh > 0) {
            const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
            bp.set_pivot_point((cx - t.bx) / t.bw, (cy - t.by) / t.bh);
        }
        const k = Math.min(1, lerp(0.55, 1, smooth(0.0, 0.9, p)));
        bp.set_scale(k, k);
        bp.opacity = Math.round(255 * smooth(0.35, 0.95, p));

        if (!this._closing && this._spring.target === 100 && this._spring.settled) {
            this._resetContent();
            return false;   // раскрылось — дальше стекло следует за меню по изменению размера
        }
        return true;
    }

    /** Меню открыто и не анимируется — стекло ровно по меню. */
    _follow() {
        if (!this._glass || !this._bp.visible || this._closing || !this._spring.settled || this._spring.value < 100)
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
        this._anim?.destroy();
        this._anim = null;
        this._box?.disconnectObject(this);
        if (this._bp) {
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
