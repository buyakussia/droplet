// Виджет «Погода», как в Droppy: голубая карточка — город, крупная температура, состояние,
// максимум/минимум и почасовой прогноз. Данные — из приложения GNOME «Погода» (GWeather).
// Цвет карточки зависит от погоды: ясно — голубая, облачно — серо-синяя, ночь — тёмная.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Weather from 'resource:///org/gnome/shell/misc/weather.js';

import {vbox} from '../util.js';

const HOURS = 6;

function temp(info) {
    try {
        // GWeather.TemperatureUnit.DEFAULT = 1 (по настройкам системы)
        const [ok, v] = info.get_value_temp(1);
        return ok ? Math.round(v) : null;
    } catch (e) {
        return null;
    }
}

function when(info) {
    try {
        const [ok, t] = info.get_value_update();
        return ok ? GLib.DateTime.new_from_unix_local(t) : null;
    } catch (e) {
        return null;
    }
}

export class WeatherWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = true;
        this.compactLeading = null;
        this.compactTrailing = null;

        this.page = vbox({style_class: 'droplet-page-weather'});
        this._card = vbox({style_class: 'droplet-wcard day'});
        const top = new St.BoxLayout({style_class: 'droplet-wcard-top'});
        const left = vbox({x_expand: true});
        const place = new St.BoxLayout({style_class: 'droplet-wcard-placebox'});
        this._place = new St.Label({style_class: 'droplet-wcard-place', y_align: Clutter.ActorAlign.CENTER});
        this._place.clutter_text.ellipsize = 3;
        place.add_child(this._place);
        place.add_child(new St.Icon({icon_name: 'find-location-symbolic', style_class: 'droplet-wcard-arrow', y_align: Clutter.ActorAlign.CENTER}));
        left.add_child(place);
        this._temp = new St.Label({style_class: 'droplet-wcard-temp'});
        left.add_child(this._temp);
        top.add_child(left);
        const right = vbox({x_align: Clutter.ActorAlign.END});
        this._icon = new St.Icon({style_class: 'droplet-wcard-icon', x_align: Clutter.ActorAlign.END});
        this._sky = new St.Label({style_class: 'droplet-wcard-sky', x_align: Clutter.ActorAlign.END});
        this._hilo = new St.Label({style_class: 'droplet-wcard-hilo', x_align: Clutter.ActorAlign.END});
        right.add_child(this._icon);
        right.add_child(this._sky);
        right.add_child(this._hilo);
        top.add_child(right);
        this._card.add_child(top);
        this._hours = new St.BoxLayout({style_class: 'droplet-wcard-hours'});
        this._card.add_child(this._hours);
        this.page.add_child(this._card);
        this._empty = new St.Label({text: 'Добавьте город в приложении «Погода»', style_class: 'droplet-dim droplet-wcard-empty', visible: false});
        this.page.add_child(this._empty);

        try {
            this._client = new Weather.WeatherClient();
            this._client.connectObject('changed', () => this._sync(), this);
        } catch (e) {
            this._client = null;
        }
        this._sync();
    }

    compactPriority() {
        return 0;
    }

    _sync() {
        const c = this._client;
        const info = c?.available && c.hasLocation ? c.info : null;
        const ok = Boolean(info?.is_valid?.());
        this._card.visible = ok;
        this._empty.visible = !ok;
        if (!ok) {
            this._ctx.relayout();
            return;
        }
        this._place.text = info.get_location_name?.() ?? '';
        const t = temp(info);
        this._temp.text = t === null ? info.get_temp_summary() : `${t}°`;
        this._icon.icon_name = info.get_symbolic_icon_name();
        let sky = '';
        try {
            sky = info.get_conditions();
            if (!sky || sky === '-')
                sky = info.get_sky();
        } catch (e) {}
        this._sky.text = sky ?? '';

        // карточка в цвет погоды
        const icon = info.get_symbolic_icon_name();
        const night = icon.includes('night') || (info.is_daytime && !info.is_daytime());
        const kind = night ? 'night' : /rain|shower|storm|snow|fog|overcast/.test(icon) ? 'gloomy' : /cloud/.test(icon) ? 'cloudy' : 'day';
        for (const k of ['day', 'night', 'gloomy', 'cloudy'])
            this._card.remove_style_class_name(k);
        this._card.add_style_class_name(kind);

        // почасовой прогноз и максимум/минимум на сегодня
        this._hours.destroy_all_children();
        let list = [];
        try {
            list = info.get_forecast_list() ?? [];
        } catch (e) {}
        const now = GLib.DateTime.new_now_local();
        const upcoming = list.filter(f => {
            const d = when(f);
            return d && d.compare(now.add_hours(-1)) >= 0;
        });
        const today = upcoming.filter(f => when(f).get_day_of_year() === now.get_day_of_year()).map(temp).filter(v => v !== null);
        if (t !== null)
            today.push(t);
        this._hilo.text = today.length ? `↑${Math.max(...today)}° ↓${Math.min(...today)}°` : '';
        for (const f of upcoming.slice(0, HOURS)) {
            const col = vbox({style_class: 'droplet-wcard-hour', x_expand: true});
            col.add_child(new St.Label({text: when(f).format('%H'), style_class: 'droplet-wcard-h', x_align: Clutter.ActorAlign.CENTER}));
            col.add_child(new St.Icon({icon_name: f.get_symbolic_icon_name(), style_class: 'droplet-wcard-hicon', x_align: Clutter.ActorAlign.CENTER}));
            const ft = temp(f);
            col.add_child(new St.Label({text: ft === null ? '' : `${ft}°`, style_class: 'droplet-wcard-ht', x_align: Clutter.ActorAlign.CENTER}));
            this._hours.add_child(col);
        }
        this._hours.visible = this._hours.get_n_children() > 0;
        this._ctx.relayout();
    }

    onPageShown(shown) {
        if (shown)
            this._client?.update();
    }

    destroy() {
        this._client?.disconnectObject(this);
        this._client = null;
        this.page.destroy();
    }
}
