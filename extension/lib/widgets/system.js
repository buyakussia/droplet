// Виджет «Система», как в Droppy: два кольца — температура и процессор — с живыми графиками,
// под ними нагрузка каждого ядра, карточки (память, видеокарта, диск, батарея, сеть, время работы)
// и программы, которые сильнее всего нагружают процессор.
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

function num(path) {
    const v = parseFloat(read(path) ?? '');
    return Number.isFinite(v) ? v : null;
}

function cpuModel() {
    const m = (read('/proc/cpuinfo') ?? '').match(/^model name\s*:\s*(.+)$/m);
    if (!m)
        return '';
    return m[1].replace(/\((R|TM)\)/gi, '').replace(/\b(CPU|Processor|with Radeon Graphics|\d+-Core)\b/gi, '')
        .replace(/@.*$/, '').replace(/\s+/g, ' ').trim();
}

/** Средняя частота ядер, ГГц. */
function cpuFreq() {
    const f = list('/sys/devices/system/cpu').filter(n => /^cpu\d+$/.test(n))
        .map(n => num(`/sys/devices/system/cpu/${n}/cpufreq/scaling_cur_freq`)).filter(x => x);
    if (f.length)
        return f.reduce((a, b) => a + b, 0) / f.length / 1e6;
    const mhz = [...(read('/proc/cpuinfo') ?? '').matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm)].map(x => parseFloat(x[1]));
    return mhz.length ? mhz.reduce((a, b) => a + b, 0) / mhz.length / 1000 : null;
}

function duration(sec) {
    sec = Math.max(0, Math.round(sec));
    const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    if (d)
        return `${d} д ${h} ч`;
    if (h)
        return `${h} ч ${m} мин`;
    return `${m} мин`;
}

/** Карточка: заголовок, крупное значение, полоска и строка подробностей. */
class Card {
    constructor(title, color) {
        this.actor = vbox({style_class: 'droplet-sys-card', x_expand: true});
        const head = new St.BoxLayout({style_class: 'droplet-sys-card-head'});
        head.add_child(new St.Label({text: title, style_class: 'droplet-sys-card-title', x_expand: true}));
        this.value = new St.Label({style_class: 'droplet-sys-card-value'});
        head.add_child(this.value);
        this.actor.add_child(head);
        this._track = new St.Widget({style_class: 'droplet-sys-bar', layout_manager: new Clutter.FixedLayout(), x_expand: true});
        this._fill = new St.Widget({style_class: 'droplet-sys-bar-fill',
            style: `background-color: rgb(${color.map(c => Math.round(c * 255)).join(',')});`});
        this._track.add_child(this._fill);
        this._track.connect('notify::width', () => this._sync());
        this.actor.add_child(this._track);
        // две строки подробностей — всегда обе, чтобы карточки были одной высоты и ничего не прыгало
        this.detail = new St.Label({style_class: 'droplet-sys-card-detail'});
        this.detail.clutter_text.ellipsize = 3;
        this.actor.add_child(this.detail);
        this.detail2 = new St.Label({style_class: 'droplet-sys-card-detail'});
        this.detail2.clutter_text.ellipsize = 3;
        this.actor.add_child(this.detail2);
        this._frac = 0;
    }

    set(value, frac, detail, detail2 = '') {
        this.value.text = value;
        this.detail2.text = detail2 || ' ';
        this._track.visible = frac !== null;
        this._frac = Math.max(0, Math.min(1, frac ?? 0));
        this.detail.text = detail ?? '';
        this._sync();
    }

    _sync() {
        const w = this._track.width;
        this._fill.set_size(Math.round(w * this._frac), this._track.height || 4);
    }
}

/** Столбики нагрузки каждого ядра. */
class Cores {
    constructor(color) {
        this._color = color;
        this._v = [];
        this.actor = new St.DrawingArea({style_class: 'droplet-sys-cores', x_expand: true});
        this.actor.connect('repaint', a => this._paint(a));
    }

    set(v) {
        this._v = v;
        this.actor.queue_repaint();
    }

    _paint(a) {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const n = this._v.length;
        if (n) {
            const gap = n > 24 ? 1.5 : 3;
            const bw = Math.max(1, (w - gap * (n - 1)) / n);
            const rr = Math.min(bw / 2, 2);
            this._v.forEach((v, i) => {
                const x = i * (bw + gap);
                const bar = (y, hh, alpha) => {
                    cr.newPath();
                    cr.arc(x + rr, y + rr, rr, Math.PI, Math.PI * 1.5);
                    cr.arc(x + bw - rr, y + rr, rr, Math.PI * 1.5, 0);
                    cr.arc(x + bw - rr, y + hh - rr, rr, 0, Math.PI / 2);
                    cr.arc(x + rr, y + hh - rr, rr, Math.PI / 2, Math.PI);
                    cr.closePath();
                    cr.setSourceRGBA(...this._color, alpha);
                    cr.fill();
                };
                bar(0, h, 0.16);
                const hh = Math.max(rr * 2, h * Math.max(0, Math.min(1, v)));
                bar(h - hh, hh, 0.95);
            });
        }
        cr.$dispose();
    }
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

        // ядра
        const coresHead = new St.BoxLayout({style_class: 'droplet-sys-section'});
        this._model = new St.Label({text: cpuModel() || 'Процессор', style_class: 'droplet-sys-section-title', x_expand: true});
        this._model.clutter_text.ellipsize = 3;
        coresHead.add_child(this._model);
        this._freq = new St.Label({style_class: 'droplet-sys-section-value'});
        coresHead.add_child(this._freq);
        this.page.add_child(coresHead);
        this._cores = new Cores(BLUE);
        this.page.add_child(this._cores.actor);

        // карточки по три в ряд, одинаковой ширины
        const grid = vbox({style_class: 'droplet-sys-cards'});
        this._memCard = new Card('Память', TEAL);
        this._gpuCard = this._gpu ? new Card('Видеокарта', [0.75, 0.45, 1]) : null;
        this._diskCard = new Card('Диск', [0.39, 0.82, 1]);
        this._batCard = this._battery ? new Card('Батарея', [0.2, 0.84, 0.29]) : null;
        this._netCard = new Card('Сеть', ORANGE);
        this._upCard = new Card('Работает', [0.6, 0.6, 0.65]);
        const cards = [this._memCard, this._gpuCard, this._diskCard, this._batCard, this._netCard, this._upCard].filter(Boolean);
        const cols = cards.length === 4 ? 2 : 3;   // четыре — два ряда по два, а не 3 + одна растянутая
        for (let i = 0; i < cards.length; i += cols) {
            const r = new St.BoxLayout({style_class: 'droplet-sys-cards-row', x_expand: true});
            r.layout_manager.homogeneous = true;
            for (const c of cards.slice(i, i + cols))
                r.add_child(c.actor);
            grid.add_child(r);
        }
        this.page.add_child(grid);

        // кто нагружает
        const procHead = new St.BoxLayout({style_class: 'droplet-sys-section'});
        procHead.add_child(new St.Label({text: 'Нагружают процессор', style_class: 'droplet-sys-section-title', x_expand: true}));
        this.page.add_child(procHead);
        // три программы в одну строку
        this._procs = [];
        const procRow = new St.BoxLayout({style_class: 'droplet-sys-procs', x_expand: true});
        procRow.layout_manager.homogeneous = true;
        for (let i = 0; i < 3; i++) {
            const pr = new St.BoxLayout({style_class: 'droplet-sys-proc', x_expand: true});
            const name = new St.Label({style_class: 'droplet-sys-proc-name', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            name.clutter_text.ellipsize = 3;
            const val = new St.Label({style_class: 'droplet-sys-proc-value', y_align: Clutter.ActorAlign.CENTER});
            pr.add_child(name);
            pr.add_child(val);
            procRow.add_child(pr);
            this._procs.push({row: pr, name, val});
        }
        this.page.add_child(procRow);

        this._prevCpu = null;
        this._prevCores = null;
        this._prevNet = null;
        this._prevDisk = null;
        this._prevProc = null;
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

    /** Нагрузка каждого ядра (0…1). */
    _coresLoad() {
        const rows = (read('/proc/stat') ?? '').split('\n').filter(l => /^cpu\d+ /.test(l))
            .map(l => {
                const v = l.split(/\s+/).slice(1).map(Number);
                return {idle: v[3] + (v[4] || 0), total: v.reduce((a, b) => a + b, 0)};
            });
        const prev = this._prevCores;
        this._prevCores = rows;
        if (!prev || prev.length !== rows.length)
            return rows.map(() => 0);
        return rows.map((c, i) => {
            const dt = c.total - prev[i].total;
            return dt > 0 ? 1 - (c.idle - prev[i].idle) / dt : 0;
        });
    }

    /** Чтение и запись всех дисков, байт/с. */
    _diskIo() {
        let rd = 0, wr = 0;
        for (const l of (read('/proc/diskstats') ?? '').split('\n')) {
            const f = l.trim().split(/\s+/);
            if (f.length < 10 || !/^(nvme\d+n\d+|sd[a-z]+|vd[a-z]+|mmcblk\d+|xvd[a-z]+)$/.test(f[2]))
                continue;
            rd += Number(f[5]) * 512;
            wr += Number(f[9]) * 512;
        }
        const now = GLib.get_monotonic_time();
        const prev = this._prevDisk;
        this._prevDisk = {rd, wr, now};
        if (!prev)
            return {rd: 0, wr: 0};
        const dt = (now - prev.now) / 1e6 || 1;
        return {rd: Math.max(0, (rd - prev.rd) / dt), wr: Math.max(0, (wr - prev.wr) / dt)};
    }

    /** Программы с наибольшей нагрузкой на процессор (процессы с одним именем складываются). */
    _topProcs() {
        const now = GLib.get_monotonic_time();
        const cur = new Map();
        for (const pid of list('/proc')) {
            if (!/^\d+$/.test(pid))
                continue;
            const st = read(`/proc/${pid}/stat`);
            if (!st)
                continue;
            const a = st.indexOf('('), b = st.lastIndexOf(')');
            const name = st.slice(a + 1, b);
            const f = st.slice(b + 2).split(' ');
            cur.set(pid, {name, t: Number(f[11]) + Number(f[12])});
        }
        const prev = this._prevProc;
        this._prevProc = {cur, now};
        if (!prev)
            return [];
        const secs = (now - prev.now) / 1e6 || 1;
        const n = GLib.get_num_processors();
        const by = new Map();
        for (const [pid, p] of cur) {
            const o = prev.cur.get(pid);
            if (!o || o.name !== p.name)
                continue;
            const d = p.t - o.t;
            if (d > 0)
                by.set(p.name, (by.get(p.name) ?? 0) + d);
        }
        // тики — сотые доли секунды; доля от всех ядер
        return [...by].map(([name, d]) => ({name, pct: d / 100 / secs / n * 100}))
            .sort((x, y) => y.pct - x.pct).slice(0, 3);
    }

    /** Через что сейчас интернет: имя интерфейса маршрута по умолчанию. */
    _iface() {
        for (const l of (read('/proc/net/route') ?? '').split('\n').slice(1)) {
            const f = l.split(/\s+/);
            if (f[1] === '00000000' && f[0])
                return /^wl/.test(f[0]) ? `Wi-Fi · ${f[0]}` : /^(en|eth)/.test(f[0]) ? `кабель · ${f[0]}` : f[0];
        }
        return 'нет подключения';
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
        return {used, total, swapTotal: m.SwapTotal ?? 0, swapUsed: (m.SwapTotal ?? 0) - (m.SwapFree ?? 0), cache: (m.Cached ?? 0) + (m.Buffers ?? 0)};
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

        // ядра
        this._cores.set(this._coresLoad());
        const f = cpuFreq();
        const load = (read('/proc/loadavg') ?? '').split(' ');
        this._freq.text = f ? `${f.toFixed(2)} ГГц` : '';

        // память
        const swap = mem.swapTotal ? `своп ${human(mem.swapUsed)} · ` : '';
        this._memCard.set(`${memPct}%`, mem.used / mem.total, `${human(mem.used)} из ${human(mem.total)}`, `${swap}кэш ${human(mem.cache)}`);

        // видеокарта
        if (this._gpuCard) {
            const dev = this._gpu.replace(/\/gpu_busy_percent$/, '');
            const busy = num(this._gpu) ?? 0;
            const vu = num(`${dev}/mem_info_vram_used`), vt = num(`${dev}/mem_info_vram_total`);
            const hw = list(`${dev}/hwmon`)[0];
            const gt = hw ? num(`${dev}/hwmon/${hw}/temp1_input`) : null;
            this._gpuCard.set(`${Math.round(busy)}%`, busy / 100,
                vu !== null && vt ? `память ${human(vu)} из ${human(vt)}` : 'нагрузка',
                gt ? `${Math.round(gt / 1000)} °C` : '');
        }

        // диск
        try {
            const info = Gio.File.new_for_path('/').query_filesystem_info('filesystem::size,filesystem::free', null);
            const size = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            const io = this._diskIo();
            this._diskCard.set(`${Math.round((size - free) / size * 100)}%`, (size - free) / size,
                `свободно ${human(free)} из ${human(size)}`, `чтение ${human(io.rd)}/с · запись ${human(io.wr)}/с`);
        } catch (e) {}

        // батарея
        if (this._batCard) {
            const b = this._battery;
            const cap = num(`${b}/capacity`) ?? 0;
            const status = (read(`${b}/status`) ?? '').trim();
            let power = num(`${b}/power_now`);
            if (power === null) {
                const c = num(`${b}/current_now`), v = num(`${b}/voltage_now`);
                power = c !== null && v !== null ? c * v / 1e6 : null;
            }
            const en = num(`${b}/energy_now`) ?? num(`${b}/charge_now`);
            const ef = num(`${b}/energy_full`) ?? num(`${b}/charge_full`);
            const st = [{Charging: 'заряжается', Discharging: 'от батареи', Full: 'заряжена', 'Not charging': 'не заряжается'}[status] ?? status.toLowerCase()];
            if (power)
                st.push(`${(power / 1e6).toFixed(1)} Вт`);
            const usePower = power && num(`${b}/energy_now`) !== null;
            let left = '';
            if (usePower && status === 'Discharging' && en)
                left = `осталось ${duration(en / power * 3600)}`;
            else if (usePower && status === 'Charging' && en && ef)
                left = `до полной ${duration((ef - en) / power * 3600)}`;
            this._batCard.set(`${Math.round(cap)}%`, cap / 100, st.filter(Boolean).join(' · '), left);
        }

        // сеть
        const net = this._net();
        this._netCard.set(`↓${human(net.down)}/с`, null, `отдача ↑${human(net.up)}/с`, this._iface());

        // время работы и нагрузка
        const up = parseFloat(read('/proc/uptime') ?? '0');
        const procs = (load[3] ?? '').split('/')[1];
        this._upCard.set(duration(up), null, `нагрузка ${load.slice(0, 3).join(' ')}`, procs ? `процессов ${procs}` : '');

        // кто нагружает
        const top = this._topProcs();
        this._prevProcShown ||= top.length > 0;
        this._procs.forEach((p, i) => {
            const t = top[i];
            p.name.text = t ? t.name : (i === 0 && !this._prevProcShown ? 'считаю…' : '—');
            p.val.text = t ? `${t.pct < 10 ? t.pct.toFixed(1) : Math.round(t.pct)}%` : '';
        });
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
