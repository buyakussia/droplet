#!/usr/bin/env -S gjs -m
// Карточка для перетаскивания файлов с полки Droplet в другие приложения.
//
// GNOME Shell не может сам начать перетаскивание в окна приложений, поэтому расширение
// запускает эту крошечную программу: карточка с файлами появляется прямо под курсором,
// расширение «передаёт» ей нажатую кнопку мыши, и перетаскивание продолжается как обычное —
// в папку, браузер, мессенджер. Если передать нажатие не вышло, карточку можно просто
// перетащить ещё раз. Закрывается сама после броска, по Esc или через 20 секунд.
//
// Запуск: gjs -m drag.js file:///путь/1 file:///путь/2 …

import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

const uris = ARGV.filter(u => u.includes('://'));
if (!uris.length)
    imports.system.exit(1);
const files = uris.map(u => Gio.File.new_for_uri(u));

const CSS = `
window { background: transparent; }
.card { background: rgba(28,28,30,0.96); border-radius: 18px; padding: 10px 14px 10px 10px;
        border: 1px solid rgba(255,255,255,0.12); color: white; }
.name { font-weight: bold; font-size: 10.5pt; }
.hint { font-size: 8.5pt; color: rgba(255,255,255,0.55); }
.badge { background: #0a84ff; color: white; border-radius: 99px; padding: 0 7px; font-weight: bold; font-size: 9pt; }
`;

function portalAvailable() {
    // спрашиваем сам портал: установлен, но не работает (нет FUSE) — тоже «нет»
    try {
        Gio.DBus.session.call_sync('org.freedesktop.portal.Documents', '/org/freedesktop/portal/documents',
            'org.freedesktop.portal.Documents', 'GetMountPoint', null, null, Gio.DBusCallFlags.NONE, 1500, null);
        return true;
    } catch (e) {
        return false;
    }
}

function iconFor(file) {
    try {
        const info = file.query_info('standard::icon,thumbnail::path,standard::content-type', Gio.FileQueryInfoFlags.NONE, null);
        const thumb = info.get_attribute_byte_string('thumbnail::path');
        if (thumb)
            return Gtk.Image.new_from_file(thumb);
        if ((info.get_content_type() ?? '').startsWith('image/'))
            return Gtk.Image.new_from_file(file.get_path());
        return Gtk.Image.new_from_gicon(info.get_icon());
    } catch (e) {
        return Gtk.Image.new_from_icon_name('text-x-generic');
    }
}

const app = new Gtk.Application({application_id: 'io.github.buyakussia.DropletDrag', flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const provider = new Gtk.CssProvider();
    provider.load_from_string?.(CSS) ?? provider.load_from_data(CSS, -1);
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

    const win = new Gtk.Window({application: app, decorated: false, resizable: false, title: 'Droplet: перетащите файл'});
    const card = new Gtk.Box({spacing: 10, css_classes: ['card']});
    const icon = iconFor(files[0]);
    icon.pixel_size = 44;
    card.append(icon);
    const text = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER});
    const name = new Gtk.Label({label: files.length === 1 ? files[0].get_basename() : `${files.length} файла(ов)`,
        xalign: 0, css_classes: ['name'], max_width_chars: 22, ellipsize: 2});
    text.append(name);
    text.append(new Gtk.Label({label: 'Перетащите, куда нужно', xalign: 0, css_classes: ['hint']}));
    card.append(text);
    if (files.length > 1)
        card.append(new Gtk.Label({label: `${files.length}`, css_classes: ['badge'], valign: Gtk.Align.CENTER}));
    win.set_child(card);

    // что отдаём: сначала обычный text/uri-list (понимают все: Nautilus, браузеры, мессенджеры),
    // затем список файлов GTK (через портал документов — для приложений в песочнице)
    const list = Gdk.FileList.new_from_array(files);
    const value = new GObject.Value();
    value.init(Gdk.FileList.$gtype);
    value.set_boxed(list);
    const providers = [Gdk.ContentProvider.new_for_bytes('text/uri-list', new GLib.Bytes(new TextEncoder().encode(`${uris.join('\r\n')}\r\n`)))];
    // список файлов GTK передаётся через портал документов; без портала получатель
    // выберет его и не сможет прочитать — тогда предлагаем только text/uri-list
    if (portalAvailable())
        providers.push(Gdk.ContentProvider.new_for_value(value));
    const content = Gdk.ContentProvider.new_union(providers);
    const drag = new Gtk.DragSource({actions: Gdk.DragAction.COPY | Gdk.DragAction.MOVE});
    drag.connect('prepare', () => content);
    drag.connect('drag-begin', (src, d) => {
        src.set_icon(new Gtk.WidgetPaintable({widget: card}), 30, 30);
        win.set_opacity(0);   // в полёте видна только иконка у курсора
        print('droplet-drag: begin');
    });
    drag.connect('drag-end', (_s, _d, deleteData) => {
        print(`droplet-drag: end ${deleteData}`);
        app.quit();
    });
    drag.connect('drag-cancel', (_s, _d, reason) => {
        print(`droplet-drag: cancel ${reason}`);
        win.set_opacity(1);
        return false;
    });
    card.add_controller(drag);

    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_c, keyval) => {
        if (keyval === Gdk.KEY_Escape)
            app.quit();
        return false;
    });
    win.add_controller(keys);
    // сообщить расширению, что карточка нарисована и готова принять нажатие
    win.connect('map', () => {
        const clock = win.get_frame_clock();
        const id = clock.connect('after-paint', () => {
            clock.disconnect(id);
            print('droplet-drag: painted');
        });
    });
    win.present();
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
        app.quit();
        return GLib.SOURCE_REMOVE;
    });
    print('droplet-drag: ready');
});
app.run([]);
