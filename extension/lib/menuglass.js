// Жидкое стекло под меню быстрых настроек GNOME (как у Apple в Пункте управления).
//
// Родной серый фон меню делается почти прозрачным (класс на uiGroup + стиль в stylesheet.css),
// а под меню подкладывается то же жидкое стекло, что и под каплей: размытые окна и обои, линза у края,
// кромка. Форма — скруглённый прямоугольник ровно по меню; стекло следует за меню, пока оно открывается
// и закрывается (меню въезжает и проявляется), и прячется, когда меню закрыто.

import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {LiquidGlass} from './liquid.js';

export class MenuGlass {
    constructor(settings) {
        this._settings = settings;
        this._qs = Main.panel.statusArea.quickSettings;
        if (!this._qs?.menu)
            return;
        this._menu = this._qs.menu;
        this._box = this._menu.box;   // .popup-menu-content.quick-settings
        this._settings.connectObject('changed::glass-menus', () => this._sync(), this);
        this._sync();
    }

    _sync() {
        const on = this._settings.get_boolean('glass-menus');
        if (on && !this._glass) {
            this._glass = new LiquidGlass(Main.layoutManager.uiGroup, this._menu.actor, this._settings, {follow: true});
            Main.layoutManager.uiGroup.add_style_class_name('droplet-glass-menus');
            this._menu.connectObject('open-state-changed', (_m, open) => this._watch(open), this);
            if (this._menu.isOpen)
                this._watch(true);
        } else if (!on && this._glass) {
            this._teardown();
        }
    }

    /** Пока меню открыто (и пока доигрывает закрытие) — подстраивать стекло каждый кадр. */
    _watch(open) {
        this._open = open;
        if (this._tick)
            return;
        this._tick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const alive = this._update();
            if (!alive) {
                this._tick = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _update() {
        const actor = this._menu.actor;
        const visible = actor.visible && actor.mapped && this._box.mapped;
        const opacity = visible ? actor.opacity / 255 : 0;
        if (!visible || opacity <= 0.01) {
            this._glass.hide();
            return this._open;   // закрыто и спрятано — можно остановиться
        }
        const [x, y] = this._box.get_transformed_position();
        const [w, h] = this._box.get_transformed_size();
        const mon = Main.layoutManager.findMonitorForActor(this._box) ?? Main.layoutManager.primaryMonitor;
        let r = 36;
        try {
            r = this._box.get_theme_node().get_border_radius(St.Corner.TOPLEFT) || r;
        } catch (e) {}
        r = Math.min(r, w / 2, h / 2);
        this._glass.show(mon, 0, x, y, w, y + h, r, opacity, null, true);
        return true;
    }

    _teardown() {
        if (this._tick)
            GLib.source_remove(this._tick);
        this._tick = 0;
        this._menu?.disconnectObject(this);
        Main.layoutManager.uiGroup.remove_style_class_name('droplet-glass-menus');
        this._glass?.destroy();
        this._glass = null;
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._teardown();
    }
}
