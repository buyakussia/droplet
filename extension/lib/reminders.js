// Напоминания в вырезе (как Pomodoro Reminders в Droppy): отдых для глаз по правилу 20-20-20,
// попить воды, размяться и своё. Срабатывают, только пока вы за компьютером (не в простое).

import GLib from 'gi://GLib';

const KINDS = {
    eyes: {key: 'reminder-eyes', every: 20, icon: 'view-reveal-symbolic', title: 'Отдых для глаз', subtitle: 'Посмотрите на что-нибудь вдали 20 секунд'},
    water: {key: 'reminder-water', every: 60, icon: 'weather-showers-symbolic', title: 'Попейте воды', subtitle: 'Стакан воды — и дальше'},
    stand: {key: 'reminder-stand', every: 45, icon: 'emoji-people-symbolic', title: 'Разомнитесь', subtitle: 'Встаньте и пройдитесь пару минут'},
    custom: {key: 'reminder-custom', every: 0, icon: 'alarm-symbolic', title: '', subtitle: 'Своё напоминание'},
};
const IDLE_LIMIT = 3 * 60 * 1000;   // в простое дольше 3 минут — отсчёт начинается заново

export class Reminders {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._last = {};
        const now = GLib.get_monotonic_time();
        for (const k of Object.keys(KINDS))
            this._last[k] = now;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 30, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        settings.connectObject('changed', (_s, key) => {
            // включили напоминание — отсчёт с этого момента
            for (const [k, v] of Object.entries(KINDS)) {
                if (key === v.key || key === `${v.key}-every`)
                    this._last[k] = GLib.get_monotonic_time();
            }
        }, this);
    }

    _idleMs() {
        try {
            return global.backend.get_core_idle_monitor().get_idletime();
        } catch (e) {
            return 0;
        }
    }

    _tick() {
        const now = GLib.get_monotonic_time();
        if (this._idleMs() > IDLE_LIMIT) {
            for (const k of Object.keys(KINDS))
                this._last[k] = now;
            return;
        }
        for (const [k, v] of Object.entries(KINDS)) {
            if (!this._settings.get_boolean(v.key))
                continue;
            const every = (k === 'custom' ? this._settings.get_int('reminder-custom-every') : v.every) * 60e6;
            if (!every || now - this._last[k] < every)
                continue;
            this._last[k] = now;
            const title = k === 'custom' ? this._settings.get_string('reminder-custom-text') || 'Напоминание' : v.title;
            this._island.showActivity({
                icon: v.icon, title, subtitle: v.subtitle, duration: 6000,
                ring: k === 'eyes' ? {value: 1, label: '20', color: [1, 0.62, 0.04]} : undefined,
            });
            break;   // не больше одного напоминания за раз
        }
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._settings.disconnectObject(this);
    }
}
