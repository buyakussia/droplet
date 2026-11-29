// «Полка» (Tray), как в Droppy: файлы ждут в капле, пока не понадобятся.
// Сюда попадают файлы, скопированные в файловом менеджере (Ctrl+C) или перетащенные на каплю.
// Плитки — превью, имя, размер и разрешение. Режим выбора (галочка слева) открывает действия:
// упаковать в zip, распаковать, собрать в папку, конвертировать картинки, переименовать,
// скопировать, показать в папке, убрать с полки, удалить в корзину.

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {startDragOut} from '../dragout.js';
import {vbox} from '../util.js';

Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');

const MIME_GNOME = 'x-special/gnome-copied-files';
const MIME_URIS = 'text/uri-list';
const PER_ROW = 4;
const ARCHIVES = /\.(zip|tar|tgz|tar\.(gz|xz|bz2|zst)|7z|rar)$/i;
const IMAGES = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|avif)$/i;

function parseUris(text, gnome) {
    let lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (gnome && (lines[0] === 'copy' || lines[0] === 'cut'))
        lines = lines.slice(1);
    return lines.filter(l => !l.startsWith('#') && l.includes('://'));
}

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

function plural(n, one, few, many) {
    const d = n % 10, h = n % 100;
    if (d === 1 && h !== 11)
        return one;
    return d >= 2 && d <= 4 && (h < 10 || h >= 20) ? few : many;
}

/** Свободное имя в папке: «Имя.zip», «Имя 2.zip»… */
function freeName(dir, base, ext = '') {
    let name = `${base}${ext}`;
    for (let i = 2; dir.get_child(name).query_exists(null); i++)
        name = `${base} ${i}${ext}`;
    return dir.get_child(name);
}

function stem(name) {
    return name.replace(/\.(tar\.(gz|xz|bz2|zst))$/i, '').replace(/\.[^.]+$/, '');
}

export class ShelfWidget {
    constructor(ctx) {
        this._ctx = ctx;
        this._settings = ctx.settings;
        this._ignoreUntil = 0;
        this._selecting = false;
        this._selected = new Set();
        this.lockSafe = false;
        this.compactLeading = null;
        this.compactTrailing = null;

        this.page = vbox({style_class: 'droplet-page-shelf'});
        const head = new St.BoxLayout({style_class: 'droplet-shelf-head'});
        this._selectBtn = this._round('object-select-symbolic', 'Выбрать', () => this._setSelecting(!this._selecting));
        head.add_child(this._selectBtn);
        this._title = new St.Label({text: 'Файлы', style_class: 'droplet-shelf-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        head.add_child(this._title);
        this._copyAll = this._round('edit-copy-symbolic', 'Скопировать всё', () => this._copy(this._files()));
        head.add_child(this._copyAll);
        this._clear = this._round('user-trash-symbolic', 'Очистить полку', () => this._settings.set_strv('shelf-files', []));
        head.add_child(this._clear);
        this.page.add_child(head);

        // ровная сетка: по PER_ROW плиток в ряд (автоматический перенос GNOME считает высоту неверно)
        this._grid = vbox({style_class: 'droplet-shelf-grid', x_expand: true});
        this.page.add_child(this._grid);
        this._empty = vbox({style_class: 'droplet-shelf-empty', x_align: Clutter.ActorAlign.CENTER});
        this._empty.add_child(new St.Icon({gicon: this._trayIcon(), style_class: 'droplet-shelf-empty-icon', x_align: Clutter.ActorAlign.CENTER}));
        this._empty.add_child(new St.Label({text: 'Перетащите файлы наверх экрана\nили скопируйте их (Ctrl+C)', style_class: 'droplet-dim droplet-center'}));
        this.page.add_child(this._empty);

        // действия с выбранными файлами
        this._actions = vbox({style_class: 'droplet-shelf-actions', visible: false, x_align: Clutter.ActorAlign.CENTER});
        this.page.add_child(this._actions);
        this._extra = vbox({style_class: 'droplet-shelf-extra', visible: false});
        this.page.add_child(this._extra);

        this._settings.connectObject('changed::shelf-files', () => this._fill(), this);
        this._selection = global.display.get_selection();
        this._selection.connectObject('owner-changed', (_s, type, source) => this._onOwner(type, source), this);
        this._fill();
    }

    _trayIcon() {
        return Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_parent()
            .get_child('icons').get_child('droplet-tray-symbolic.svg'));
    }

    _round(icon, tip, fn) {
        const b = new St.Button({style_class: 'droplet-shelf-round', child: new St.Icon({icon_name: icon}), accessible_name: tip, can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        b.connect('clicked', fn);
        return b;
    }

    compactPriority() {
        return 0;
    }

    _files() {
        return this._settings.get_strv('shelf-files');
    }

    // ------------------------------------------------------------------ откуда берутся файлы

    _onOwner(type, source) {
        if (type !== Meta.SelectionType.SELECTION_CLIPBOARD || !source)
            return;
        if (GLib.get_monotonic_time() < this._ignoreUntil)
            return;
        const mimes = source.get_mimetypes();
        const mime = mimes.includes(MIME_GNOME) ? MIME_GNOME : mimes.includes(MIME_URIS) ? MIME_URIS : null;
        if (!mime)
            return;
        St.Clipboard.get_default().get_content(St.ClipboardType.CLIPBOARD, mime, (_c, bytes) => {
            const data = bytes?.get_data?.() ?? bytes;
            if (!data || !data.length)
                return;
            const uris = parseUris(new TextDecoder().decode(data), mime === MIME_GNOME)
                .filter(u => u.startsWith('file://'));
            if (uris.length)
                this._add(uris);
        });
    }

    /** Файлы, перетащенные на каплю. */
    addUris(uris) {
        this._add(uris.filter(u => u.startsWith('file://')), 'Перетащено на полку');
    }

    _add(uris, how = null, quiet = false) {
        if (!uris.length)
            return;
        const limit = Math.max(1, this._settings.get_int('shelf-limit'));
        const rest = this._files().filter(u => !uris.includes(u));
        this._settings.set_strv('shelf-files', [...uris, ...rest].slice(0, limit));
        if (quiet)
            return;
        const first = Gio.File.new_for_uri(uris[0]);
        const n = uris.length;
        this._ctx.island.showActivity({
            icon: this._icon(first),
            title: n === 1 ? first.get_basename() : `${n} ${plural(n, 'файл', 'файла', 'файлов')} на полке`,
            subtitle: how ?? (n === 1 ? 'На полке — нажмите, чтобы открыть' : 'Нажмите, чтобы открыть полку'),
            duration: 2200,
            private: true,
            onClick: () => this._ctx.showTab('shelf'),
        });
    }

    // ------------------------------------------------------------------ плитки

    _info(file) {
        try {
            return file.query_info('standard::type,standard::icon,standard::size,standard::content-type,thumbnail::path', Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            return null;
        }
    }

    _icon(file, info = this._info(file)) {
        const thumb = info?.get_attribute_byte_string('thumbnail::path');
        if (thumb)
            return Gio.FileIcon.new(Gio.File.new_for_path(thumb));
        // картинку без миниатюры показываем саму (если не огромная)
        if (IMAGES.test(file.get_basename() ?? '') && (info?.get_size() ?? 0) < 25e6)
            return Gio.FileIcon.new(file);
        return info?.get_icon() ?? Gio.ThemedIcon.new('text-x-generic');
    }

    _meta(file, info) {
        if (!info)
            return '';
        if (info.get_file_type?.() === Gio.FileType.DIRECTORY)
            return 'папка';
        const parts = [human(info.get_size())];
        if (IMAGES.test(file.get_basename() ?? '')) {
            try {
                const [fmt, w, h] = GdkPixbuf.Pixbuf.get_file_info(file.get_path());
                if (fmt && w)
                    parts.push(`${w}×${h}`);
            } catch (e) {}
        }
        return parts.join(' · ');
    }

    _tile(uri) {
        const file = Gio.File.new_for_uri(uri);
        const info = this._info(file);
        const tile = new St.Button({style_class: 'droplet-tile', can_focus: true, reactive: true, track_hover: true});
        const box = vbox({x_align: Clutter.ActorAlign.CENTER});
        const pic = new St.Widget({layout_manager: new Clutter.BinLayout(), style_class: 'droplet-tile-pic', x_align: Clutter.ActorAlign.CENTER});
        pic.add_child(new St.Icon({gicon: this._icon(file, info), style_class: 'droplet-tile-icon', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
        const check = new St.Icon({icon_name: 'object-select-symbolic', style_class: 'droplet-tile-check', x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START, visible: this._selecting});
        if (this._selected.has(uri))
            check.add_style_pseudo_class('checked');
        pic.add_child(check);
        box.add_child(pic);
        const name = new St.Label({text: file.get_basename() ?? uri, style_class: 'droplet-tile-name', x_align: Clutter.ActorAlign.CENTER});
        name.clutter_text.ellipsize = 2; // MIDDLE
        box.add_child(name);
        box.add_child(new St.Label({text: this._meta(file, info), style_class: 'droplet-tile-meta', x_align: Clutter.ActorAlign.CENTER}));
        tile.set_child(box);
        if (this._selected.has(uri))
            tile.add_style_pseudo_class('checked');
        // потянули плитку — файл перетаскивается наружу (в папку, браузер, мессенджер)
        tile.connect('button-press-event', (_a, e) => {
            this._press = e.get_button() === Clutter.BUTTON_PRIMARY ? e.get_coords() : null;
            return Clutter.EVENT_PROPAGATE;
        });
        tile.connect('motion-event', (_a, e) => {
            if (!this._press || !(e.get_state() & Clutter.ModifierType.BUTTON1_MASK))
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = e.get_coords();
            if (Math.hypot(x - this._press[0], y - this._press[1]) < 8)
                return Clutter.EVENT_PROPAGATE;
            this._press = null;
            tile.fake_release();
            this._dragOut(uri);
            return Clutter.EVENT_STOP;
        });
        tile.connect('clicked', () => {
            if (this._dragging)
                return;
            if (this._selecting)
                this._toggle(uri);
            else
                this._open(uri);
        });
        return tile;
    }

    /** Перетаскивание наружу: выбранные файлы (если плитка среди них) или один этот. */
    _dragOut(uri) {
        const uris = this._selecting && this._selected.has(uri) ? this._sel() : [uri];
        this._dragging = true;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._dragging = false;
            return GLib.SOURCE_REMOVE;
        });
        startDragOut(uris, () => this._ctx.island.collapse());
    }

    _fill() {
        this._grid.destroy_all_children();
        const files = this._files().filter(u => Gio.File.new_for_uri(u).query_exists(null));
        for (const u of [...this._selected]) {
            if (!files.includes(u))
                this._selected.delete(u);
        }
        let row = null;
        files.forEach((uri, i) => {
            if (i % PER_ROW === 0) {
                row = new St.BoxLayout({style_class: 'droplet-shelf-row'});
                this._grid.add_child(row);
            }
            row.add_child(this._tile(uri));
        });
        const has = files.length > 0;
        if (!has && this._selecting)
            this._selecting = false;
        this._grid.visible = has;
        this._empty.visible = !has;
        this._copyAll.visible = has && !this._selecting;
        this._clear.visible = has && !this._selecting;
        this._selectBtn.visible = has;
        if (this._selecting)
            this._selectBtn.add_style_pseudo_class('checked');
        else
            this._selectBtn.remove_style_pseudo_class('checked');
        this._title.text = this._selecting
            ? (this._selected.size ? `Выбрано: ${this._selected.size}` : 'Выберите файлы')
            : 'Файлы';
        this._fillActions();
        this._ctx.relayout();
    }

    // ------------------------------------------------------------------ выбор и действия

    _setSelecting(on) {
        this._selecting = on;
        if (!on)
            this._selected.clear();
        this._extra.visible = false;
        this._fill();
    }

    _toggle(uri) {
        if (this._selected.has(uri))
            this._selected.delete(uri);
        else
            this._selected.add(uri);
        this._extra.visible = false;
        this._fill();
    }

    _sel() {
        return this._files().filter(u => this._selected.has(u));
    }

    _fillActions() {
        this._actions.destroy_all_children();
        const sel = this._sel();
        this._actions.visible = this._selecting && sel.length > 0;
        if (!this._actions.visible) {
            this._extra.visible = false;
            return;
        }
        const names = sel.map(u => Gio.File.new_for_uri(u).get_basename() ?? '');
        let row = null, count = 0;
        const act = (icon, label, fn) => {
            if (count++ % 6 === 0) {
                row = new St.BoxLayout({style_class: 'droplet-shelf-actions-row', x_align: Clutter.ActorAlign.CENTER});
                this._actions.add_child(row);
            }
            const b = new St.Button({style_class: 'droplet-shelf-action', can_focus: true});
            const col = vbox({x_align: Clutter.ActorAlign.CENTER});
            col.add_child(new St.Icon({icon_name: icon, x_align: Clutter.ActorAlign.CENTER}));
            col.add_child(new St.Label({text: label, x_align: Clutter.ActorAlign.CENTER}));
            b.set_child(col);
            b.connect('clicked', fn);
            row.add_child(b);
        };
        act('media-zip-symbolic', 'Zip', () => this._zip(sel));
        if (names.some(n => ARCHIVES.test(n)))
            act('folder-open-symbolic', 'Распаковать', () => this._unzip(sel.filter((_u, i) => ARCHIVES.test(names[i]))));
        act('folder-new-symbolic', 'В папку', () => this._toFolder(sel));
        if (names.some(n => IMAGES.test(n)))
            act('image-x-generic-symbolic', 'Конвертировать', () => this._showConvert(sel.filter((_u, i) => IMAGES.test(names[i]))));
        if (sel.length === 1)
            act('document-edit-symbolic', 'Имя', () => this._showRename(sel[0]));
        act('edit-copy-symbolic', 'Копировать', () => this._copy(sel));
        act('folder-symbolic', 'Показать', () => this._showInFolder(sel[0]));
        act('list-remove-symbolic', 'Убрать', () => this._removeMany(sel));
        act('user-trash-symbolic', 'В корзину', () => this._trash(sel));
    }

    /** Строка выбора под действиями (формат конвертации, новое имя). */
    _showExtra(build) {
        this._extra.destroy_all_children();
        build(this._extra);
        this._extra.visible = true;
        this._ctx.relayout();
    }

    _showConvert(uris) {
        this._showExtra(box => {
            const row = new St.BoxLayout({style_class: 'droplet-shelf-extra-row', x_align: Clutter.ActorAlign.CENTER});
            row.add_child(new St.Label({text: 'В формат:', style_class: 'droplet-dim', y_align: Clutter.ActorAlign.CENTER}));
            for (const [fmt, label] of [['jpg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP'], ['small', 'Сжать']]) {
                const b = new St.Button({style_class: 'droplet-chip', label, can_focus: true});
                b.connect('clicked', () => this._convert(uris, fmt));
                row.add_child(b);
            }
            box.add_child(row);
        });
    }

    _showRename(uri) {
        const file = Gio.File.new_for_uri(uri);
        this._showExtra(box => {
            const row = new St.BoxLayout({style_class: 'droplet-shelf-extra-row'});
            const entry = new St.Entry({style_class: 'droplet-shelf-entry', text: file.get_basename(), can_focus: true, x_expand: true});
            const ok = new St.Button({style_class: 'droplet-chip', label: 'Готово', can_focus: true});
            const apply = () => {
                const name = entry.text.trim();
                if (!name || name.includes('/') || name === file.get_basename())
                    return;
                try {
                    const dest = file.set_display_name(name, null);
                    this._replace([uri], [dest.get_uri()]);
                    this._ctx.island.releaseKeyboard();
                    this._extra.visible = false;
                } catch (e) {
                    this._notify('dialog-error-symbolic', 'Не удалось переименовать', e.message);
                }
            };
            entry.clutter_text.connect('activate', apply);
            ok.connect('clicked', apply);
            row.add_child(entry);
            row.add_child(ok);
            box.add_child(row);
            this._ctx.island.grabKeyboard(entry.clutter_text);
            const base = stem(file.get_basename());
            entry.clutter_text.set_selection(0, base.length);
        });
    }

    async _run(argv, cwd) {
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDERR_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE});
        if (cwd)
            launcher.set_cwd(cwd);
        const proc = launcher.spawnv(argv);
        await proc.wait_check_async(null);
    }

    _tool(...names) {
        return names.find(n => GLib.find_program_in_path(n)) ?? null;
    }

    _notify(icon, title, subtitle) {
        this._ctx.island.collapse();
        this._ctx.island.showActivity({icon, title, subtitle, duration: 2600, onClick: () => this._ctx.showTab('shelf')});
    }

    async _zip(uris) {
        const files = uris.map(u => Gio.File.new_for_uri(u));
        const dir = files[0].get_parent();
        const out = freeName(dir, files.length === 1 ? stem(files[0].get_basename()) : 'Архив', '.zip');
        // пути относительно общей папки, чтобы в архиве не было полного пути
        const rel = files.map(f => dir.get_relative_path(f) ?? f.get_path());
        try {
            if (this._tool('zip'))
                await this._run(['zip', '-r', '-q', out.get_path(), ...rel], dir.get_path());
            else if (this._tool('bsdtar'))
                await this._run(['bsdtar', '-a', '-cf', out.get_path(), ...rel], dir.get_path());
            else if (this._tool('7z'))
                await this._run(['7z', 'a', '-tzip', out.get_path(), ...rel], dir.get_path());
            else
                throw new Error('Установите zip, libarchive (bsdtar) или 7zip');
            this._selecting = false;
            this._selected.clear();
            this._add([out.get_uri()], null, true);
            this._notify('media-zip-symbolic', out.get_basename(), 'Архив создан и лежит на полке');
        } catch (e) {
            this._notify('dialog-error-symbolic', 'Не удалось создать архив', e.message);
        }
    }

    async _unzip(uris) {
        const made = [];
        try {
            for (const uri of uris) {
                const file = Gio.File.new_for_uri(uri);
                const dest = freeName(file.get_parent(), stem(file.get_basename()));
                dest.make_directory_with_parents(null);
                if (this._tool('bsdtar'))
                    await this._run(['bsdtar', '-xf', file.get_path(), '-C', dest.get_path()]);
                else if (/\.zip$/i.test(file.get_basename()) && this._tool('unzip'))
                    await this._run(['unzip', '-q', file.get_path(), '-d', dest.get_path()]);
                else if (this._tool('7z'))
                    await this._run(['7z', 'x', `-o${dest.get_path()}`, file.get_path()]);
                else if (this._tool('tar'))
                    await this._run(['tar', '-xf', file.get_path(), '-C', dest.get_path()]);
                else
                    throw new Error('Установите libarchive (bsdtar), unzip или 7zip');
                made.push(dest.get_uri());
            }
            this._selecting = false;
            this._selected.clear();
            this._add(made, null, true);
            this._notify('folder-open-symbolic', 'Распаковано', made.length === 1 ? Gio.File.new_for_uri(made[0]).get_basename() : `${made.length} ${plural(made.length, 'папка', 'папки', 'папок')}`);
        } catch (e) {
            this._notify('dialog-error-symbolic', 'Не удалось распаковать', e.message);
        }
    }

    /** Собрать выбранные файлы в новую папку рядом с первым. */
    _toFolder(uris) {
        const files = uris.map(u => Gio.File.new_for_uri(u));
        const folder = freeName(files[0].get_parent(), 'Новая папка');
        try {
            folder.make_directory(null);
            for (const f of files)
                f.move(folder.get_child(f.get_basename()), Gio.FileCopyFlags.NONE, null, null);
            this._selecting = false;
            this._selected.clear();
            this._replace(uris, [folder.get_uri()]);
            this._notify('folder-new-symbolic', folder.get_basename(), `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')} внутри`);
        } catch (e) {
            this._notify('dialog-error-symbolic', 'Не удалось собрать в папку', e.message);
        }
    }

    async _convert(uris, fmt) {
        const tool = this._tool('magick', 'convert');
        if (!tool) {
            this._notify('dialog-error-symbolic', 'Нужен ImageMagick', 'sudo pacman -S imagemagick');
            return;
        }
        const made = [];
        try {
            for (const uri of uris) {
                const file = Gio.File.new_for_uri(uri);
                const base = stem(file.get_basename());
                const ext = fmt === 'small' ? 'jpg' : fmt;
                const out = freeName(file.get_parent(), fmt === 'small' ? `${base} (сжато)` : base, `.${ext}`);
                const args = fmt === 'small'
                    ? ['-resize', '1920x1920>', '-quality', '78', '-strip']
                    : ['-quality', '92'];
                await this._run([tool, file.get_path(), ...args, out.get_path()]);
                made.push(out.get_uri());
            }
            this._selecting = false;
            this._selected.clear();
            this._extra.visible = false;
            this._add(made, null, true);
            this._notify('image-x-generic-symbolic', 'Готово', `${made.length} ${plural(made.length, 'картинка', 'картинки', 'картинок')} на полке`);
        } catch (e) {
            this._notify('dialog-error-symbolic', 'Не удалось конвертировать', e.message);
        }
    }

    _trash(uris) {
        let n = 0;
        for (const u of uris) {
            try {
                Gio.File.new_for_uri(u).trash(null);
                n++;
            } catch (e) {}
        }
        this._selecting = false;
        this._selected.clear();
        this._removeMany(uris);
        this._notify('user-trash-symbolic', `В корзине: ${n}`, 'Восстановить можно из корзины');
    }

    /** Заменить файлы на полке (переименование, папка), сохраняя место в списке. */
    _replace(oldUris, newUris) {
        const list = this._files();
        const at = Math.max(0, list.findIndex(u => oldUris.includes(u)));
        const rest = list.filter(u => !oldUris.includes(u) && !newUris.includes(u));
        rest.splice(at, 0, ...newUris);
        this._settings.set_strv('shelf-files', rest);
    }

    _removeMany(uris) {
        this._settings.set_strv('shelf-files', this._files().filter(u => !uris.includes(u)));
    }

    /** Положить файлы в буфер обмена, чтобы вставить их в другой папке. */
    _copy(uris) {
        if (!uris.length)
            return;
        this._ignoreUntil = GLib.get_monotonic_time() + 1e6;
        const text = `copy\n${uris.join('\n')}`;
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, MIME_GNOME,
            new GLib.Bytes(new TextEncoder().encode(text)));
        this._ctx.island.collapse();
        this._ctx.island.showActivity({
            icon: 'edit-copy-symbolic',
            title: uris.length === 1 ? 'Файл скопирован' : `Скопировано файлов: ${uris.length}`,
            subtitle: 'Вставьте в нужную папку (Ctrl+V)',
            duration: 1800,
        });
    }

    _open(uri) {
        this._ctx.island.collapse();
        try {
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            logError(e, 'droplet: open');
        }
    }

    _showInFolder(uri) {
        this._ctx.island.collapse();
        Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
            'org.freedesktop.FileManager1', 'ShowItems', new GLib.Variant('(ass)', [[uri], '']),
            null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    onPageShown(shown) {
        if (!shown && this._selecting)
            this._setSelecting(false);
    }

    onStateChanged(state) {
        if (state === 'expanded')
            this._fill();
        else if (this._selecting)
            this._setSelecting(false);
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._selection.disconnectObject(this);
        this.page.destroy();
    }
}
