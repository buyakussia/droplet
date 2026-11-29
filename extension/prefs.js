// Настройки капли: какие виджеты показывать и в каком порядке, поведение.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {WIDGETS} from './lib/catalog.js';

export default class DropletPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(560, 640);
        const page = new Adw.PreferencesPage({title: 'Капля', icon_name: 'preferences-system-symbolic'});
        window.add(page);

        // ---------------------------------------------------------------- виджеты
        const group = new Adw.PreferencesGroup({
            title: 'Виджеты',
            description: 'Включённые виджеты есть на странице «Виджеты». Значок домика — показать на «Главной» (до четырёх рядом). Порядок — стрелками.',
        });
        page.add(group);
        let rows = [];
        const order = () => {
            const enabled = settings.get_strv('widgets');
            const rest = WIDGETS.map(w => w.id).filter(id => !enabled.includes(id));
            return [...enabled.filter(id => WIDGETS.some(w => w.id === id)), ...rest];
        };
        const fill = () => {
            for (const r of rows)
                group.remove(r);
            rows = [];
            const ids = order();
            const enabled = settings.get_strv('widgets');
            ids.forEach((id, i) => {
                const w = WIDGETS.find(x => x.id === id);
                const row = new Adw.ActionRow({title: w.title, subtitle: w.subtitle});
                row.add_prefix(new Gtk.Image({icon_name: w.icon}));
                const move = (icon, delta, sensitive) => {
                    const b = new Gtk.Button({icon_name: icon, valign: Gtk.Align.CENTER, sensitive, css_classes: ['flat']});
                    b.connect('clicked', () => {
                        const list = order();
                        const [x] = list.splice(i, 1);
                        list.splice(i + delta, 0, x);
                        const on = settings.get_strv('widgets');
                        settings.set_strv('widgets', list.filter(v => on.includes(v)));
                        const home = settings.get_strv('home-widgets');
                        settings.set_strv('home-widgets', list.filter(v => home.includes(v)));
                        fill();
                    });
                    row.add_suffix(b);
                };
                if (id !== 'shelf') {
                    const home = new Gtk.ToggleButton({
                        icon_name: 'go-home-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'],
                        tooltip_text: 'На «Главной»', active: settings.get_strv('home-widgets').includes(id),
                    });
                    home.connect('toggled', () => {
                        let list = settings.get_strv('home-widgets').filter(v => v !== id);
                        if (home.active)
                            list.push(id);
                        // порядок — как в общем списке; не больше четырёх
                        list = order().filter(v => list.includes(v));
                        if (list.length > 4) {
                            home.active = false;
                            return;
                        }
                        settings.set_strv('home-widgets', list);
                    });
                    row.add_suffix(home);
                }
                move('go-up-symbolic', -1, i > 0);
                move('go-down-symbolic', 1, i < ids.length - 1);
                const sw = new Gtk.Switch({active: enabled.includes(id), valign: Gtk.Align.CENTER});
                sw.connect('notify::active', () => {
                    const on = new Set(settings.get_strv('widgets'));
                    sw.active ? on.add(id) : on.delete(id);
                    settings.set_strv('widgets', order().filter(v => on.has(v)));
                });
                row.add_suffix(sw);
                row.set_activatable_widget(sw);
                group.add(row);
                rows.push(row);
            });
        };
        fill();

        // ---------------------------------------------------------------- вид
        const look = new Adw.PreferencesGroup({title: 'Вид'});
        page.add(look);
        const shape = new Adw.ComboRow({
            title: 'Форма капли',
            subtitle: 'Вырез прилегает к краю экрана, как на MacBook; остров парит под краем, как Dynamic Island',
            model: Gtk.StringList.new(['Вырез', 'Остров']),
        });
        const ids = ['notch', 'island'];
        shape.selected = Math.max(0, ids.indexOf(settings.get_string('shape')));
        shape.connect('notify::selected', () => settings.set_string('shape', ids[shape.selected]));
        look.add(shape);
        const finish = new Adw.ComboRow({
            title: 'Отделка',
            subtitle: 'Стекло: чёрное у края экрана, ниже — полупрозрачное',
            model: Gtk.StringList.new(['Чёрная', 'Стекло']),
        });
        const finishes = ['black', 'glass'];
        finish.selected = Math.max(0, finishes.indexOf(settings.get_string('finish')));
        finish.connect('notify::selected', () => settings.set_string('finish', finishes[finish.selected]));
        look.add(finish);
        const transp = new Adw.SwitchRow({
            title: 'Прозрачная верхняя панель',
            subtitle: 'В том числе когда приложение развёрнуто на весь экран',
        });
        settings.bind('transparent-panel', transp, 'active', 0);
        look.add(transp);
        const solid = new Adw.SwitchRow({
            title: 'Непрозрачная над окнами',
            subtitle: 'Делать панель чёрной, когда окно касается её края',
        });
        settings.bind('panel-solid-with-windows', solid, 'active', 0);
        settings.bind('transparent-panel', solid, 'sensitive', 0);
        look.add(solid);

        // ---------------------------------------------------------------- поведение
        const behavior = new Adw.PreferencesGroup({title: 'Поведение'});
        page.add(behavior);
        const sw = (key, title, subtitle) => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', 0);
            behavior.add(row);
        };
        sw('expand-on-hover', 'Раскрывать при наведении', 'Иначе — по щелчку. Правый щелчок открывает календарь и уведомления');
        sw('show-notifications', 'Уведомления в капле', 'Коротко показывать новые уведомления');
        sw('replace-banners', 'Вместо баннеров GNOME', 'Не дублировать уведомление стандартным всплывающим окном (оно останется в списке уведомлений)');
        sw('media-activity', 'Новый трек', 'Коротко показывать название при смене трека');
        sw('show-battery', 'Батарея', 'Зарядка, полный заряд и низкий заряд');
        sw('download-activity', 'Загрузки', 'Коротко показывать файл, который только что скачался');
        sw('downloads-to-shelf', 'Загрузки — на полку', 'Класть каждый скачанный файл на полку');
        sw('device-activity', 'Устройства Bluetooth', 'Наушники, мышь и другие: подключение и заряд');
        sw('hud', 'Громкость и яркость в капле', 'Тонкая полоска в капле вместо стандартного окошка GNOME');

        const pomo = new Adw.PreferencesGroup({title: 'Таймер Pomodoro'});
        page.add(pomo);
        const spin = (key, title, min, max) => {
            const row = Adw.SpinRow.new_with_range(min, max, 1);
            row.title = title;
            settings.bind(key, row, 'value', 0);
            pomo.add(row);
        };
        spin('pomodoro-focus', 'Фокус, минут', 1, 180);
        spin('pomodoro-break', 'Перерыв, минут', 1, 60);
        spin('pomodoro-long', 'Длинный перерыв, минут', 1, 90);
        spin('pomodoro-every', 'Длинный перерыв после фокусов', 2, 10);

        const shelf = new Adw.PreferencesGroup({title: 'Полка файлов'});
        page.add(shelf);
        const limit = Adw.SpinRow.new_with_range(1, 50, 1);
        limit.title = 'Сколько файлов держать';
        settings.bind('shelf-limit', limit, 'value', 0);
        shelf.add(limit);
    }
}
