// Виджет «Система», как в Droppy: два кольца — температура и процессор — с живыми графиками,
// ниже строка: память, видеокарта, диск, батарея, сеть.
// Данные читаются из /proc и /sys раз в 1,5 с — и только пока виджет на экране.

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {vbox} from '../util.js';

const HISTORY = 40;
const ORANGE = [1, 0.58, 0.2];
const BLUE = [0.45, 0.47, 1];
const TEAL = [0.25, 0.85, 0.7];

function read(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes);
    } catch (e) {
        return null;
    }
}

function human(bytes) {
    const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let i = 0;
    while (bytes >= 1024 && i < u.length - 1) {
        bytes /= 1024;
        i++;
    }
    return `${bytes < 10 && i ? bytes.toFixed(1) : Math.round(bytes)} ${u[i]}`;
}

function list(dir) {
    try {
        const en = Gio.File.new_for_path(dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const out = [];
        let info;
        while ((info = en.next_file(null)))
            out.push(info.get_name());
        return out.sort();
    } catch (e) {
        return [];
    }
}

function findGpuBusy() {
    for (let i = 0; i < 4; i++) {
        const p = `/sys/class/drm/card${i}/device/gpu_busy_percent`;
        if (GLib.file_test(p, GLib.FileTest.EXISTS))
            return p;
    }
    return null;
}

function findBattery() {
    for (const name of list('/sys/class/power_supply')) {
        if ((read(`/sys/class/power_supply/${name}/type`) ?? '').trim() === 'Battery')
            return `/sys/class/power_supply/${name}`;
    }
    return null;
}

/** Датчик температуры процессора: hwmon (coretemp, k10temp…), иначе thermal_zone. */
function findTemp() {
    const known = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'soc_thermal', 'acpitz'];
    const hw = list('/sys/class/hwmon').map(h => ({h, name: (read(`/sys/class/hwmon/${h}/name`) ?? '').trim()}));
    for (const k of known) {
        const m = hw.find(x => x.name === k);
        if (m && GLib.file_test(`/sys/class/hwmon/${m.h}/temp1_input`, GLib.FileTest.EXISTS))
            return `/sys/class/hwmon/${m.h}/temp1_input`;
    }
    for (const z of list('/sys/class/thermal').filter(n => n.startsWith('thermal_zone'))) {
        const type = (read(`/sys/class/thermal/${z}/type`) ?? '').trim();
        if (/x86_pkg|cpu|soc|acpitz/i.test(type))
            return `/sys/class/thermal/${z}/temp`;
    }
    return null;
}

/** Кольцо с значком в центре. */
class Gauge {
    constructor(icon, color) {
        this._color = color;
        this._frac = 0;
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout(), style_class: 'droplet-gauge', y_align: Clutter.ActorAlign.CENTER});
        this._area = new St.DrawingArea({x_expand: true, y_expand: true});
        this._area.connect('repaint', a => this._paint(a));
        this.actor.add_child(this._area);
        this.actor.add_child(new St.Icon({gicon: icon, style_class: 'droplet-gauge-icon',
            style: `color: rgb(${color.map(c => Math.round(c * 255)).join(',')});`,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
    }

    set(frac) {
        this._frac = Math.max(0, Math.min(1, frac));
        this._area.queue_repaint();
    }

    _paint(a) {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const lw = 4.5;
        const r = Math.min(w, h) / 2 - lw / 2 - 1;
        cr.setLineWidth(lw);
        cr.setLineCap(1);
        cr.setSourceRGBA(...this._color, 0.2);
        cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
        cr.stroke();
        if (this._frac > 0) {
            cr.setSourceRGBA(...this._color, 1);
            cr.arc(w / 2, h / 2, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this._frac);
            cr.stroke();
        }
        cr.$dispose();
    }
}

/** Живой график: линия и мягкая заливка под ней. */
class Spark {
    constructor(color) {
        this._color = color;
        this._values = [];
        this.actor = new St.DrawingArea({style_class: 'droplet-spark', x_expand: true});
        this.actor.connect('repaint', a => this._paint(a));
    }

    push(v) {
        this._values.push(Math.max(0, Math.min(1, v)));
        if (this._values.length > HISTORY)
            this._values.shift();
        this.actor.queue_repaint();
    }

    _paint(a) {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const v = this._values;
        if (v.length > 1) {
            const step = w / (HISTORY - 1);
            const x0 = w - (v.length - 1) * step;
            const y = val => h - 3 - val * (h - 6);
            cr.moveTo(x0, y(v[0]));
            for (let i = 1; i < v.length; i++)
                cr.lineTo(x0 + i * step, y(v[i]));
            const line = cr.copyPath();
            cr.lineTo(w, h);
            cr.lineTo(x0, h);
            cr.closePath();
            const pat = new Cairo.LinearGradient(0, 0, 0, h);
            pat.addColorStopRGBA(0, ...this._color, 0.35);
            pat.addColorStopRGBA(1, ...this._color, 0);
            cr.setSource(pat);
            cr.fill();
            cr.appendPath(line);
            cr.setSourceRGBA(...this._color, 1);
            cr.setLineWidth(1.8);
            cr.setLineJoin(1);
            cr.stroke();
            // точка на последнем значении
            cr.arc(w - 2, y(v[v.length - 1]), 2.5, 0, Math.PI * 2);
            cr.fill();
        }
        cr.$dispose();
    }
}

/** Половина виджета: подпись, кольцо, крупное значение и график. `mirror` — кольцо справа. */
class Half {
    constructor(title, icon, color, mirror) {
        this.actor = vbox({style_class: 'droplet-sys-half', x_expand: true});
        const c = color.map(x => Math.round(x * 255)).join(',');
        this.title = new St.Label({text: title, style_class: 'droplet-sys-title', style: `color: rgb(${c});`,
            x_align: mirror ? Clutter.ActorAlign.END : Clutter.ActorAlign.START});
        this.actor.add_child(this.title);
        const row = new St.BoxLayout({style_class: 'droplet-sys-row'});
        this.gauge = new Gauge(icon, color);
        const text = vbox({y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        const valueRow = new St.BoxLayout({x_align: mirror ? Clutter.ActorAlign.END : Clutter.ActorAlign.START});
        this.value = new St.Label({style_class: 'droplet-sys-value', y_align: Clutter.ActorAlign.END});
        this.unit = new St.Label({style_class: 'droplet-sys-unit', y_align: Clutter.ActorAlign.END});
        valueRow.add_child(this.value);
        valueRow.add_child(this.unit);
        text.add_child(valueRow);
        this.sub = new St.Label({style_class: 'droplet-sys-sub', x_align: mirror ? Clutter.ActorAlign.END : Clutter.ActorAlign.START});
        text.add_child(this.sub);
        if (mirror) {
            row.add_child(text);
            row.add_child(this.gauge.actor);
        } else {
            row.add_child(this.gauge.actor);
            row.add_child(text);
        }
        this.actor.add_child(row);
        this.spark = new Spark(color);
        this.actor.add_child(this.spark.actor);
    }

    set(frac, value, unit, sub = '') {
        this.gauge.set(frac);
        this.spark.push(frac);
        this.value.text = value;
        this.unit.text = unit;
        this.sub.text = sub;
        this.sub.visible = Boolean(sub);
    }
}

export class SystemWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = false;
        this.compactLeading = null;
        this.compactTrailing = null;
        this._timer = 0;
        this._gpu = findGpuBusy();
        this._battery = findBattery();
        this._temp = findTemp();
        const icon = name => Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_parent()
            .get_child('icons').get_child(`${name}.svg`));

        this.page = vbox({style_class: 'droplet-page-system'});
        const top = new St.BoxLayout({style_class: 'droplet-sys-top'});
        // без датчика температуры слева — память
        this._left = this._temp
            ? new Half('Температура', icon('droplet-thermometer-symbolic'), ORANGE, false)
            : new Half('Память', icon('droplet-memory-symbolic'), TEAL, false);
        this._cpuHalf = new Half('ЦП', icon('droplet-cpu-symbolic'), BLUE, true);
        top.add_child(this._left.actor);
        top.add_child(this._cpuHalf.actor);
        this.page.add_child(top);

        this._chips = new St.BoxLayout({style_class: 'droplet-sys-chips'});
        this.page.add_child(this._chips);
        this._prevCpu = null;
        this._prevNet = null;
    }

    compactPriority() {
        return 0;
    }

    _cpu() {
        const line = (read('/proc/stat') ?? '').split('\n')[0];
        const v = line.split(/\s+/).slice(1).map(Number);
        const idle = v[3] + (v[4] || 0);
        const total = v.reduce((a, b) => a + b, 0);
        const prev = this._prevCpu;
        this._prevCpu = {idle, total};
        if (!prev || total === prev.total)
            return 0;
        return 1 - (idle - prev.idle) / (total - prev.total);
    }

    _mem() {
        const m = {};
        for (const l of (read('/proc/meminfo') ?? '').split('\n')) {
            const [k, v] = l.split(':');
            if (v)
                m[k] = parseInt(v) * 1024;
        }
        const total = m.MemTotal ?? 1;
        const used = total - (m.MemAvailable ?? 0);
        return {used, total};
    }

    _net() {
        let rx = 0, tx = 0;
        for (const l of (read('/proc/net/dev') ?? '').split('\n').slice(2)) {
            const [name, rest] = l.split(':');
            if (!rest || name.trim() === 'lo')
                continue;
            const v = rest.trim().split(/\s+/).map(Number);
            rx += v[0];
            tx += v[8];
        }
        const now = GLib.get_monotonic_time();
        const prev = this._prevNet;
        this._prevNet = {rx, tx, now};
        if (!prev)
            return {down: 0, up: 0};
        const dt = (now - prev.now) / 1e6 || 1;
        return {down: (rx - prev.rx) / dt, up: (tx - prev.tx) / dt};
    }

    _chip(title, value) {
        const box = new St.BoxLayout({style_class: 'droplet-sys-chip'});
        box.add_child(new St.Label({text: title, style_class: 'droplet-sys-chip-title', y_align: Clutter.ActorAlign.CENTER}));
        box.add_child(new St.Label({text: value, style_class: 'droplet-sys-chip-value', y_align: Clutter.ActorAlign.CENTER}));
        this._chips.add_child(box);
    }

    _update() {
        const cpu = this._cpu();
        this._cpuHalf.set(cpu, `${Math.round(cpu * 100)}`, '%', `${GLib.get_num_processors()} потоков`);
        const mem = this._mem();
        const memPct = Math.round(mem.used / mem.total * 100);
        if (this._temp) {
            const t = parseInt(read(this._temp) ?? '0') / 1000;
            const word = t < 70 ? 'Норма' : t < 85 ? 'Тепло' : 'Горячо';
            this._left.set(t / 100, `${Math.round(t)}`, '°C', word);
        } else {
            this._left.set(mem.used / mem.total, `${memPct}`, '%', `${human(mem.used)} из ${human(mem.total)}`);
        }

        this._chips.destroy_all_children();
        if (this._temp)
            this._chip('Память', `${memPct}%`);
        if (this._gpu)
            this._chip('ГП', `${Math.round(parseInt(read(this._gpu) ?? '0'))}%`);
        try {
            const info = Gio.File.new_for_path('/').query_filesystem_info('filesystem::size,filesystem::free', null);
            const size = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            this._chip('Диск', `${Math.round((size - free) / size * 100)}%`);
        } catch (e) {}
        if (this._battery)
            this._chip('Батарея', `${parseInt(read(`${this._battery}/capacity`) ?? '0')}%`);
        const net = this._net();
        this._chip('Сеть', `↓${human(net.down)}/с ↑${human(net.up)}/с`);
    }

    _run(on) {
        if (on && !this._timer) {
            this._update();
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                this._update();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!on && this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
    }

    onPageShown(shown) {
        this._shown = shown;
        this._run(shown && this._ctx.island.state === 'expanded');
    }

    onStateChanged(state) {
        this._run(state === 'expanded' && this._shown);
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this.page.destroy();
    }
}
