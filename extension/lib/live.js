// Live Activities, как в Droppy: короткие события в капле сами по себе.
//   • файл скачан — имя, размер, куда сохранён и зелёная галочка; щелчок — показать в папке;
//   • Bluetooth-устройство подключилось (наушники, мышь…) — имя и заряд кольцом.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const TEMP = /\.(part|crdownload|download|tmp|partial|opdownload)$|^\.|~$/i;
const GREEN = [0.2, 0.84, 0.35];

function human(bytes) {
    if (bytes < 1000)
        return `${bytes} байт`;
    const u = ['КБ', 'МБ', 'ГБ', 'ТБ'];
    let i = -1;
    do {
        bytes /= 1000;
        i++;
    } while (bytes >= 1000 && i < u.length - 1);
    return `${bytes < 10 ? bytes.toFixed(1) : Math.round(bytes)} ${u[i]}`;
}

const BT_ICONS = {
    'audio-headphones': 'audio-headphones-symbolic', 'audio-headset': 'audio-headset-symbolic',
    'audio-card': 'audio-speakers-symbolic', 'input-mouse': 'input-mouse-symbolic',
    'input-keyboard': 'input-keyboard-symbolic', 'input-gaming': 'input-gaming-symbolic',
    'input-tablet': 'input-tablet-symbolic', 'phone': 'phone-symbolic',
};

export class LiveWatcher {
    constructor(island, settings, addToShelf) {
        this._island = island;
        this._settings = settings;
        this._addToShelf = addToShelf;
        this._recent = new Map();
        this._pending = new Map();
        this._watchDownloads();
        this._watchBluetooth();
    }

    // ------------------------------------------------------------------ загрузки

    _watchDownloads() {
        const home = GLib.get_home_dir();
        let path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
        if (!path || path === home)
            path = GLib.build_filenamev([home, 'Downloads']);
        if (!GLib.file_test(path, GLib.FileTest.IS_DIR))
            return;
        this._dir = Gio.File.new_for_path(path);
        try {
            this._monitor = this._dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        } catch (e) {
            return;
        }
        const E = Gio.FileMonitorEvent;
        this._monitor.connect('changed', (_m, file, other, event) => {
            if (event === E.RENAMED || event === E.MOVED_IN)
                this._settle(other ?? file);
            else if (event === E.CREATED || event === E.CHANGES_DONE_HINT)
                this._settle(file);
        });
    }

    /** Файл пишется кусками — ждём, пока размер перестанет меняться, и только тогда показываем. */
    _settle(file) {
        const name = file?.get_basename();
        if (!name || TEMP.test(name) || !this._settings.get_boolean('download-activity'))
            return;
        const key = file.get_path();
        if (this._pending.has(key))
            GLib.source_remove(this._pending.get(key));
        this._pending.set(key, GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._pending.delete(key);
            this._announce(file);
            return GLib.SOURCE_REMOVE;
        }));
    }

    _announce(file) {
        const key = file.get_path();
        const now = GLib.get_monotonic_time();
        if (now - (this._recent.get(key) ?? 0) < 15e6)
            return;
        let info;
        try {
            info = file.query_info('standard::size,standard::icon,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            return;   // файл уже переименовали или удалили
        }
        if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() === 0)
            return;
        this._recent.set(key, now);
        const uri = file.get_uri();
        if (this._settings.get_boolean('downloads-to-shelf'))
            this._addToShelf?.([uri]);
        this._island.showActivity({
            icon: info.get_icon(),
            title: file.get_basename(),
            subtitle: `${human(info.get_size())} · ${this._dir.get_basename()}`,
            ring: {check: true, color: GREEN},
            duration: 3200,
            private: true,
            onClick: () => Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
                'org.freedesktop.FileManager1', 'ShowItems', new GLib.Variant('(ass)', [[uri], '']),
                null, Gio.DBusCallFlags.NONE, -1, null, null),
        });
    }

    // ------------------------------------------------------------------ Bluetooth

    _watchBluetooth() {
        try {
            this._system = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
        } catch (e) {
            return;
        }
        this._btSub = this._system.signal_subscribe('org.bluez', 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            null, 'org.bluez.Device1', Gio.DBusSignalFlags.NONE, (_c, _s, path, _i, _n, params) => {
                const [, changed] = params.deepUnpack();
                if (!('Connected' in changed) || !this._settings.get_boolean('device-activity'))
                    return;
                const connected = changed.Connected.deepUnpack();
                // заряд наушники сообщают не сразу — даём им секунду
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, connected ? 1500 : 0, () => {
                    this._device(path, connected);
                    return GLib.SOURCE_REMOVE;
                });
            });
    }

    _getAll(path, iface) {
        try {
            const res = this._system.call_sync('org.bluez', path, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [iface]), new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 1000, null);
            const [props] = res.deepUnpack();
            return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.deepUnpack()]));
        } catch (e) {
            return null;
        }
    }

    _device(path, connected) {
        const dev = this._getAll(path, 'org.bluez.Device1');
        if (!dev)
            return;
        const battery = connected ? this._getAll(path, 'org.bluez.Battery1')?.Percentage : undefined;
        const pct = typeof battery === 'number' ? battery : null;
        this._island.showActivity({
            icon: BT_ICONS[dev.Icon] ?? 'bluetooth-active-symbolic',
            title: dev.Alias ?? dev.Name ?? 'Устройство',
            subtitle: connected ? 'Подключено' : 'Отключено',
            ring: pct !== null ? {value: pct / 100, label: `${pct}`, color: pct <= 20 ? [1, 0.27, 0.23] : GREEN} : undefined,
            duration: 2600,
        });
    }

    destroy() {
        for (const id of this._pending.values())
            GLib.source_remove(id);
        this._pending.clear();
        this._monitor?.cancel();
        this._monitor = null;
        if (this._btSub)
            this._system.signal_unsubscribe(this._btSub);
        this._btSub = 0;
    }
}
