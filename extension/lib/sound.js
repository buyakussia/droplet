// Общие функции звука поверх микшера GNOME (тот же, что в меню быстрых настроек).

import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';

import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const ICONS = ['audio-volume-muted-symbolic', 'audio-volume-low-symbolic',
    'audio-volume-medium-symbolic', 'audio-volume-high-symbolic'];

export function mixer() {
    return Volume.getMixerControl();
}

export function volumeIcon(frac, muted = false) {
    if (muted || frac <= 0)
        return ICONS[0];
    return ICONS[Math.min(3, 1 + Math.floor(frac * 3))];
}

export function maxVolume() {
    return mixer().get_vol_max_norm();
}

export function defaultSink() {
    return mixer().get_default_sink();
}

export function streamFrac(stream) {
    return stream ? stream.volume / maxVolume() : 0;
}

export function setStreamFrac(stream, frac) {
    if (!stream)
        return;
    frac = Math.max(0, Math.min(1, frac));
    if (stream.is_muted && frac > 0)
        stream.change_is_muted(false);
    stream.volume = frac * maxVolume();
    stream.push_volume();
}

/** Устройства вывода. В Gvc нет списка — перебираем небольшие id. */
export function outputs() {
    const c = mixer();
    const list = [];
    for (let id = 0; id < 256; id++) {
        const d = c.lookup_output_id(id);
        if (d)
            list.push(d);
    }
    return list;
}

export function activeOutputId() {
    const c = mixer();
    const sink = c.get_default_sink();
    const dev = sink ? c.lookup_device_from_stream(sink) : null;
    return dev ? dev.get_id() : -1;
}

export function setOutput(device) {
    mixer().change_output(device);
}

/** Монохромный значок устройства — в стиле капли (цветные значки GNOME выбиваются). */
export function deviceIcon(d) {
    const name = (d.get_icon_name?.() || '').replace(/-symbolic$/, '');
    const text = `${name} ${d.get_description?.() ?? ''} ${d.get_port_name?.() ?? ''}`.toLowerCase();
    if (/head(phone|set)|наушник|earbud|airpod|bluez|bluetooth/.test(text))
        return 'audio-headphones-symbolic';
    if (/hdmi|displayport|video-display|monitor/.test(text))
        return 'video-display-symbolic';
    if (/usb/.test(text) && /headset|microphone/.test(text))
        return 'audio-headset-symbolic';
    return 'audio-speakers-symbolic';
}

export function deviceName(d) {
    return d.get_description() || d.get_origin() || 'Устройство';
}

/** Потоки приложений (браузер, Spotify…), без системных звуков событий. */
export function appStreams() {
    return mixer().get_sink_inputs().filter(s => !s.is_event_stream && !s.is_virtual);
}

// ---------------------------------------------------------------------- «пошёл звук»
// Превью на YouTube и других сайтах беззвучные, а настоящее видео или музыка открывают
// звуковой поток. По этому плеер в браузере отличает «я включил» от «навёл курсор».

const BROWSER = /chrom|firefox|brave|vivaldi|opera|edge|yandex|librewolf|waterfox|zen|floorp|epiphany|webkit|falkon|qutebrowser/i;

class AudioWatch {
    constructor() {
        this._starts = new Map();   // id потока → когда он стал слышен (мкс)
        this._control = mixer();
        this._control.connectObject(
            'stream-added', (_c, id) => this._track(id),
            'stream-removed', (_c, id) => this._starts.delete(id), this);
        for (const s of this._control.get_sink_inputs())
            this._track(s.get_id(), true);
    }

    // Gvc не всегда знает состояние потока приложения (бывает INVALID) и громкость приходит
    // не сразу — поэтому «не слышен» только явно приостановленный или выключенный поток
    _audible(s) {
        const paused = s.state === Gvc.MixerStreamState.IDLE || s.state === Gvc.MixerStreamState.SUSPENDED;
        return !paused && !s.is_muted;
    }

    _track(id, existing = false) {
        const s = this._control.lookup_stream_id(id);
        if (!s || !(s instanceof Gvc.MixerSinkInput) || s.is_event_stream)
            return;
        const update = () => {
            if (!this._audible(s))
                this._starts.delete(id);
            else if (!this._starts.has(id))
                this._starts.set(id, existing ? 0 : GLib.get_monotonic_time());
        };
        s.connectObject('notify::state', update, 'notify::is-muted', update, this);
        update();
        existing = false;
    }

    /** У браузера стал слышен звук не раньше чем за 1,5 с до `sinceUs` и звучит сейчас? */
    browserStarted(sinceUs) {
        for (const [id, at] of this._starts) {
            const s = this._control.lookup_stream_id(id);
            if (!s || !this._audible(s))
                continue;
            const name = `${s.get_application_id?.() ?? ''} ${s.get_name() ?? ''} ${s.get_description?.() ?? ''}`;
            if (BROWSER.test(name) && at >= sinceUs - 1.5e6)
                return true;
        }
        return false;
    }

    destroy() {
        this._control.disconnectObject(this);
        for (const s of this._control.get_sink_inputs())
            s.disconnectObject(this);
        this._starts.clear();
    }
}

let audioWatch = null;
let audioUsers = 0;

export function holdAudioWatch() {
    audioUsers++;
    audioWatch ??= new AudioWatch();
    return audioWatch;
}

export function releaseAudioWatch() {
    if (--audioUsers <= 0) {
        audioWatch?.destroy();
        audioWatch = null;
        audioUsers = 0;
    }
}
