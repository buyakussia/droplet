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
            description: 'Включённые виджеты есть на странице «Виджеты». Домик — показать на «Главной» (до четырёх рядом). Звёздочка — в избранном, в пилюле навигации (до двух). Порядок — стрелками.',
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
                    const fav = new Gtk.ToggleButton({
                        icon_name: 'starred-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'],
                        tooltip_text: 'В избранном (в пилюле навигации, до двух)', active: settings.get_strv('favorites').includes(id),
                    });
                    fav.connect('toggled', () => {
                        let list = settings.get_strv('favorites').filter(v => v !== id);
                        if (fav.active)
                            list.push(id);
                        if (list.length > 2) {
                            fav.active = false;
                            return;
                        }
                        settings.set_strv('favorites', list);
                    });
                    row.add_suffix(fav);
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
        const outline = new Adw.SwitchRow({title: 'Обводка', subtitle: 'Тонкая светлая кромка — вырез виден на тёмных обоях'});
        settings.bind('outline', outline, 'active', 0);
        look.add(outline);
        const blur = new Adw.SwitchRow({title: 'Размытие под стеклом', subtitle: 'Обои и окна под раскрытой каплей размываются, как Liquid Glass (для отделки «Стекло»)'});
        settings.bind('glass-blur', blur, 'active', 0);
        look.add(blur);
        const wins = new Adw.SwitchRow({title: 'Окна под стеклом', subtitle: 'Под каплей видны и преломляются окна, а не только обои. Если под каплей играет видео, нагрузка чуть выше'});
        settings.bind('glass-windows', wins, 'active', 0);
        look.add(wins);
        const gmenus = new Adw.SwitchRow({title: 'Стекло в быстрых настройках', subtitle: 'Меню Wi-Fi, громкости и яркости (справа вверху) — тоже из жидкого стекла'});
        settings.bind('glass-menus', gmenus, 'active', 0);
        look.add(gmenus);
        const gstyle = new Adw.ComboRow({title: 'Стиль стекла', subtitle: 'Прозрачное — как Liquid Glass у Apple; матовое — темнее и сильнее размыто',
            model: Gtk.StringList.new(['Прозрачное', 'Матовое'])});
        gstyle.selected = settings.get_string('glass-style') === 'frosted' ? 1 : 0;
        gstyle.connect('notify::selected', () => settings.set_string('glass-style', gstyle.selected ? 'frosted' : 'clear'));
        look.add(gstyle);
        const icons = new Adw.ComboRow({title: 'Значки виджетов', subtitle: 'В меню «Виджеты»: прозрачное стекло или цветные плитки',
            model: Gtk.StringList.new(['Прозрачные', 'Цветные'])});
        icons.selected = settings.get_string('widget-icons') === 'color' ? 1 : 0;
        icons.connect('notify::selected', () => settings.set_string('widget-icons', icons.selected ? 'color' : 'clear'));
        look.add(icons);
        const refr = Adw.SpinRow.new_with_range(0, 250, 10);
        refr.title = 'Преломление у кромки, %';
        refr.subtitle = 'Насколько сильно стекло изгибает фон у краёв (толщина стекла)';
        settings.bind('glass-refraction', refr, 'value', 0);
        look.add(refr);
        const light = Adw.SpinRow.new_with_range(0, 359, 15);
        light.title = 'Угол света, °';
        light.subtitle = 'Откуда падает свет на стекло: 0 — сверху, 90 — справа, 315 — сверху слева';
        settings.bind('glass-light-angle', light, 'value', 0);
        look.add(light);
        const glass = Adw.SpinRow.new_with_range(5, 90, 5);
        glass.title = 'Уровень стекла, %';
        glass.subtitle = 'Где чёрное переходит в стекло (для отделки «Стекло»)';
        settings.bind('glass-level', glass, 'value', 0);
        look.add(glass);
        const nw = Adw.SpinRow.new_with_range(0, 500, 10);
        nw.title = 'Ширина свёрнутого выреза';
        nw.subtitle = 'Наименьшая ширина в пикселях; 0 — по содержимому';
        settings.bind('notch-width', nw, 'value', 0);
        look.add(nw);
        const speed = new Adw.ComboRow({title: 'Скорость анимации', model: Gtk.StringList.new(['Медленно', 'Обычно', 'Быстро', 'Мгновенно'])});
        const speeds = ['slow', 'normal', 'fast', 'instant'];
        speed.selected = Math.max(0, speeds.indexOf(settings.get_string('animation-speed')));
        speed.connect('notify::selected', () => settings.set_string('animation-speed', speeds[speed.selected]));
        look.add(speed);

        // ---------------------------------------------------------------- поведение
        const behavior = new Adw.PreferencesGroup({title: 'Поведение'});
        page.add(behavior);
        const sw = (key, title, subtitle) => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', 0);
            behavior.add(row);
        };
        sw('expand-on-hover', 'Раскрывать при наведении', 'Иначе — по щелчку. Правый щелчок открывает календарь и уведомления');
        const delay = Adw.SpinRow.new_with_range(50, 2000, 50);
        delay.title = 'Задержка раскрытия, мс';
        delay.subtitle = 'Сколько держать курсор на вырезе, чтобы он раскрылся';
        settings.bind('expand-delay', delay, 'value', 0);
        settings.bind('expand-on-hover', delay, 'sensitive', 0);
        behavior.add(delay);
        sw('show-bubble', 'Пузырёк второго события', 'Когда играет музыка, таймер и «Не засыпать» показываются пузырьком рядом с вырезом');
        sw('show-notifications', 'Уведомления в капле', 'Коротко показывать новые уведомления');
        sw('replace-banners', 'Вместо баннеров GNOME', 'Не дублировать уведомление стандартным всплывающим окном (оно останется в списке уведомлений)');
        sw('media-activity', 'Новый трек', 'Коротко показывать название при смене трека');
        const mstyle = new Adw.ComboRow({
            title: 'Как показывать новый трек',
            subtitle: 'Авто: тонкой полосой в вырезе, пока вы в приложении, и карточкой на пустом рабочем столе',
            model: Gtk.StringList.new(['Авто', 'Всегда полосой', 'Всегда карточкой']),
        });
        const mstyles = ['auto', 'slim', 'full'];
        mstyle.selected = Math.max(0, mstyles.indexOf(settings.get_string('media-activity-style')));
        mstyle.connect('notify::selected', () => settings.set_string('media-activity-style', mstyles[mstyle.selected]));
        settings.bind('media-activity', mstyle, 'sensitive', 0);
        behavior.add(mstyle);
        sw('show-battery', 'Батарея', 'Зарядка, полный заряд и низкий заряд');
        sw('download-activity', 'Загрузки', 'Коротко показывать файл, который только что скачался');
        sw('downloads-to-shelf', 'Загрузки — на полку', 'Класть каждый скачанный файл на полку');
        sw('device-activity', 'Устройства Bluetooth', 'Наушники, мышь и другие: подключение и заряд');
        sw('event-reminders', 'Напоминания о событиях', 'За 15 и за 1 минуту до начала — в вырезе, со звуком');
        sw('event-progress', 'Идущее событие', 'Пока событие идёт — кольцо и «ещё N мин» в свёрнутом вырезе');
        sw('network-activity', 'Wi-Fi и VPN', 'Подключение и отключение сети и VPN');
        sw('drive-activity', 'Флешки и диски', 'Подключён — имя и свободное место; щелчок открывает');
        sw('capslock-hud', 'Caps Lock', 'Коротко показывать, что Caps Lock включён или выключен');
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

        const pomoRem = new Adw.PreferencesGroup({title: 'Напоминания', description: 'Срабатывают, только пока вы за компьютером'});
        page.add(pomoRem);
        const rsw = (key, title, subtitle) => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', 0);
            pomoRem.add(row);
        };
        rsw('reminder-eyes', 'Отдых для глаз', 'Каждые 20 минут — посмотреть вдаль 20 секунд (правило 20-20-20)');
        rsw('reminder-water', 'Вода', 'Каждый час');
        rsw('reminder-stand', 'Размяться', 'Каждые 45 минут');
        rsw('reminder-custom', 'Своё напоминание', null);
        const ctext = new Adw.EntryRow({title: 'Текст своего напоминания'});
        settings.bind('reminder-custom-text', ctext, 'text', 0);
        pomoRem.add(ctext);
        const cevery = Adw.SpinRow.new_with_range(5, 480, 5);
        cevery.title = 'Своё напоминание: каждые, минут';
        settings.bind('reminder-custom-every', cevery, 'value', 0);
        pomoRem.add(cevery);

        const more = new Adw.PreferencesGroup({title: 'Плеер и календарь'});
        page.add(more);
        const thin = new Adw.SwitchRow({title: 'Тонкая полоска времени', subtitle: 'Более тонкая линия прогресса в плеере'});
        settings.bind('thin-timeline', thin, 'active', 0);
        more.add(thin);
        const week = new Adw.ComboRow({title: 'Первый день недели', model: Gtk.StringList.new(['Понедельник', 'Воскресенье'])});
        week.selected = settings.get_string('week-start') === 'sunday' ? 1 : 0;
        week.connect('notify::selected', () => settings.set_string('week-start', week.selected ? 'sunday' : 'monday'));
        more.add(week);

        const shelf = new Adw.PreferencesGroup({title: 'Полка файлов'});
        page.add(shelf);
        const limit = Adw.SpinRow.new_with_range(1, 50, 1);
        limit.title = 'Сколько файлов держать';
        settings.bind('shelf-limit', limit, 'value', 0);
        shelf.add(limit);
    }
}
