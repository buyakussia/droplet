// Виджет «Текст песни» (как Lyrics в Droppy): синхронный текст рядом с плеером —
// текущая строка крупно, соседние приглушённо, строки плавно сменяются.
// Текст берётся с открытого сервиса lrclib.net (отправляются только название трека,
// исполнитель, альбом и длительность) и кэшируется на диске. На «Главной» виджет
// прячется сам, если у песни нет текста. По умолчанию выключен — включается в настройках.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {PlayerManager} from '../mpris.js';
import * as Sound from '../sound.js';
import {vbox} from '../util.js';

const CACHE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'droplet', 'lyrics']);
const API = 'https://lrclib.net/api';

/** «[01:23.45]строка» → [{t: секунды, text}] по возрастанию времени. */
export function parseLrc(lrc) {
    const out = [];
    for (const line of (lrc ?? '').split(/\r?\n/)) {
        const stamps = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
        if (!stamps.length)
            continue;
        const text = line.replace(/\[[^\]]*\]/g, '').trim();
        for (const m of stamps)
            out.push({t: Number(m[1]) * 60 + Number(m[2]), text});
    }
    return out.sort((a, b) => a.t - b.t);
}

export class LyricsWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this.lockSafe = true;
        this.compactLeading = null;
        this.compactTrailing = null;
        this._lines = [];
        this._key = null;
        this._index = -2;
        this._timer = 0;
        this._session = new Soup.Session({timeout: 10, user_agent: 'Droplet GNOME Shell extension (https://github.com/buyakussia/droplet)'});
        this._cancel = new Gio.Cancellable();

        // высота постоянная: смена строк не должна дёргать размер выреза
        this.page = vbox({style_class: 'droplet-page-lyrics', clip_to_allocation: true});
        this._rows = [0, 1, 2, 3].map(i => {
            const l = new St.Label({style_class: `droplet-lyrics-line ${i === 1 ? 'current' : ''}`});
            // текущая строка переносится (до двух строк), соседние — обрезаются многоточием
            l.clutter_text.line_wrap = i === 1;
            l.clutter_text.ellipsize = i === 1 ? 0 : 3;
            this.page.add_child(l);
            return l;
        });
        this._status = new St.Label({style_class: 'droplet-dim droplet-lyrics-status', visible: false});
        this.page.add_child(this._status);

        this._audio = Sound.holdAudioWatch();
        this._manager = new PlayerManager(p => this._onPlayer(p), since => this._audio?.browserStarted(since));
    }

    compactPriority() {
        return 0;
    }

    /** На «Главной» прячемся, если текста нет. */
    hideOnHome() {
        return !this._lines.length;
    }

    _onPlayer(p) {
        this._player = p;
        const key = p?.settled || p?.playing === false ? `${p.artist}|${p.title}` : null;
        if (p?.title && key && key !== this._key) {
            this._key = key;
            this._lines = [];
            this._index = -2;
            this._show('Ищу текст…');
            this._ctx.homeChanged?.();
            this._fetch(p).then(lines => {
                if (this._key !== key)
                    return;
                this._lines = lines ?? [];
                this._index = -2;
                if (!this._lines.length)
                    this._show('У этой песни нет текста');
                this._ctx.homeChanged?.();
                this._sync();
            }).catch(e => {
                if (this._key === key)
                    this._show('Не удалось загрузить текст');
                log(`droplet: lyrics: ${e.message}`);
            });
        } else if (!p?.title) {
            this._key = null;
            this._lines = [];
            this._show('Ничего не играет');
            this._ctx.homeChanged?.();
        }
        this._updateTimer();
    }

    _show(text) {
        this._status.text = text;
        this._status.visible = true;
        for (const r of this._rows)
            r.visible = false;
        this._ctx.relayout();
    }

    // ------------------------------------------------------------------ загрузка

    _cachePath(p) {
        const id = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, `${p.artist}|${p.title}|${p.album}`, -1);
        return GLib.build_filenamev([CACHE, `${id}.lrc`]);
    }

    async _get(url) {
        const msg = Soup.Message.new('GET', url);
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(msg, GLib.PRIORITY_LOW, this._cancel, (s, res) => {
                try {
                    resolve(s.send_and_read_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        if (msg.get_status() === 404)
            return null;
        if (msg.get_status() !== 200)
            throw new Error(`HTTP ${msg.get_status()}`);
        return JSON.parse(new TextDecoder().decode(bytes.get_data()));
    }

    async _fetch(p) {
        const path = this._cachePath(p);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            const [, data] = GLib.file_get_contents(path);
            return parseLrc(new TextDecoder().decode(data));
        }
        const q = (k, v) => v ? `${k}=${encodeURIComponent(v)}` : null;
        const artist = p.artist.split(',')[0].trim();
        const params = [q('track_name', p.title), q('artist_name', artist), q('album_name', p.album),
            p.length ? `duration=${Math.round(p.length / 1e6)}` : null].filter(Boolean).join('&');
        let res = await this._get(`${API}/get?${params}`);
        if (!res?.syncedLyrics) {
            const found = await this._get(`${API}/search?${[q('track_name', p.title), q('artist_name', artist)].filter(Boolean).join('&')}`);
            res = (found ?? []).find(r => r.syncedLyrics) ?? null;
        }
        const lrc = res?.syncedLyrics ?? '';
        GLib.mkdir_with_parents(CACHE, 0o700);
        GLib.file_set_contents(path, lrc);   // пустой файл — «текста нет», чтобы не спрашивать снова
        return parseLrc(lrc);
    }

    // ------------------------------------------------------------------ показ

    _sync() {
        const lines = this._lines;
        if (!lines.length)
            return;
        const pos = (this._player?.currentPosition() ?? 0) / 1e6 + 0.25;
        let i = -1;
        while (i + 1 < lines.length && lines[i + 1].t <= pos)
            i++;
        if (i === this._index)
            return;
        const forward = i === this._index + 1;
        this._index = i;
        this._status.visible = false;
        const text = k => (k >= 0 && k < lines.length ? lines[k].text || '♪' : '');
        [i - 1, i, i + 1, i + 2].forEach((k, n) => {
            const r = this._rows[n];
            r.visible = true;
            r.text = k === -1 && n === 1 ? '♪' : text(k);
        });
        // строки «подъезжают» снизу, как в Droppy
        if (forward) {
            for (const r of this._rows) {
                r.remove_all_transitions();
                r.translation_y = 10;
                r.ease({translation_y: 0, duration: 280, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            }
        }
        this._ctx.relayout();
    }

    _updateTimer() {
        const need = Boolean(this._player?.playing) && this._shown && this._ctx.island.state === 'expanded' && this._lines.length;
        if (need && !this._timer) {
            this._player?.refreshPosition();
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                this._sync();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!need && this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
    }

    onPageShown(shown) {
        this._shown = shown;
        this._index = -2;
        this._sync();
        this._updateTimer();
    }

    onStateChanged() {
        this._updateTimer();
    }

    destroy() {
        this._cancel.cancel();
        if (this._timer)
            GLib.source_remove(this._timer);
        this._manager.destroy();
        this._audio = null;
        Sound.releaseAudioWatch();
        this.page.destroy();
    }
}
