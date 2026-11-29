// Обложки треков: локальные файлы как есть, ссылки из интернета (Spotify и др.) — в кэш.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const CACHE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'droplet', 'art']);
const MAX_FILES = 60;
let session = null;

function cachePath(url) {
    return GLib.build_filenamev([CACHE, GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1)]);
}

/** Путь к файлу обложки или null. */
export function resolveArt(url) {
    return new Promise(resolve => {
        if (!url)
            return resolve(null);
        if (url.startsWith('file://')) {
            const path = Gio.File.new_for_uri(url).get_path();
            return resolve(path && GLib.file_test(path, GLib.FileTest.EXISTS) ? path : null);
        }
        if (!/^https?:\/\//.test(url))
            return resolve(null);
        const path = cachePath(url);
        if (GLib.file_test(path, GLib.FileTest.EXISTS))
            return resolve(path);
        session ??= new Soup.Session({timeout: 10});
        const msg = Soup.Message.new('GET', url);
        if (!msg)
            return resolve(null);
        session.send_and_read_async(msg, GLib.PRIORITY_LOW, null, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                if (msg.get_status() !== 200)
                    return resolve(null);
                GLib.mkdir_with_parents(CACHE, 0o700);
                GLib.file_set_contents(path, bytes.get_data());
                prune();
                resolve(path);
            } catch (e) {
                resolve(null);
            }
        });
    });
}

function prune() {
    try {
        const dir = Gio.File.new_for_path(CACHE);
        const en = dir.enumerate_children('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const files = [];
        let info;
        while ((info = en.next_file(null)))
            files.push([info.get_attribute_uint64('time::modified'), info.get_name()]);
        files.sort((a, b) => b[0] - a[0]);
        for (const [, name] of files.slice(MAX_FILES))
            dir.get_child(name).delete(null);
    } catch (e) {}
}

export function dropSession() {
    session?.abort();
    session = null;
}

/**
 * Яркий цвет обложки для визуализатора (как в Droppy): берём самый насыщенный из уменьшенной
 * копии и чуть осветляем. Возвращает CSS-цвет или null.
 */
export function artAccent(path) {
    if (!path)
        return null;
    try {
        const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 12, 12, false);
        const data = pb.get_pixels();
        const n = pb.get_n_channels(), stride = pb.get_rowstride();
        let best = null, bestScore = -1;
        for (let y = 0; y < pb.get_height(); y++) {
            for (let x = 0; x < pb.get_width(); x++) {
                const i = y * stride + x * n;
                const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                const sat = max ? (max - min) / max : 0;
                const score = sat * 0.7 + (max / 255) * 0.3;
                if (max > 60 && score > bestScore) {
                    bestScore = score;
                    best = [r, g, b];
                }
            }
        }
        if (!best || bestScore < 0.25)
            return null;
        // поднимаем яркость, чтобы полоски читались на чёрном
        const k = 230 / Math.max(...best);
        return `rgb(${best.map(c => Math.round(Math.min(255, c * k))).join(',')})`;
    } catch (e) {
        return null;
    }
}
