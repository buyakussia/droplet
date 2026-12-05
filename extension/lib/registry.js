// Набор виджетов: создаёт включённые в настройках, собирает раскрытую каплю и решает,
// кто показывается в свёрнутом виде и в «подглядывании».
//
// Страницы раскрытой капли, как в Droppy:
//   home    — «Главная»: до четырёх виджетов рядом, через тонкие разделители;
//   tray    — «Полка» с файлами;
//   widgets — сетка всех включённых виджетов; щелчок открывает виджет на всю каплю (страница = id виджета).
// Под каплей — стеклянная пилюля навигации: главная, полка (со счётчиком), виджеты | настройки.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {WIDGETS} from './catalog.js';
import {DropWatcher} from './drop.js';
import {LiveWatcher} from './live.js';
import {Reminders} from './reminders.js';
import {OsdOverride} from './osd.js';
import * as Sound from './sound.js';
import {StatusWatcher} from './status.js';
import {TabBar} from './tabbar.js';
import {vbox} from './util.js';
import {AudioWidget} from './widgets/audio.js';
import {AwakeWidget} from './widgets/awake.js';
import {CalendarWidget} from './widgets/calendar.js';
import {ClipboardWidget} from './widgets/clipboard.js';
import {LyricsWidget} from './widgets/lyrics.js';
import {MediaWidget} from './widgets/media.js';
import {NotesWidget} from './widgets/notes.js';
import {PomodoroWidget} from './widgets/pomodoro.js';
import {ShelfWidget} from './widgets/shelf.js';
import {SystemWidget} from './widgets/system.js';
import {WeatherWidget} from './widgets/weather.js';

const CLASSES = {
    media: MediaWidget, calendar: CalendarWidget, audio: AudioWidget, shelf: ShelfWidget,
    clipboard: ClipboardWidget, notes: NotesWidget, pomodoro: PomodoroWidget, system: SystemWidget,
    weather: WeatherWidget, awake: AwakeWidget, lyrics: LyricsWidget,
};

export class Registry {
    constructor(island, settings, extension) {
        this._island = island;
        this._settings = settings;
        this._extension = extension;
        this._widgets = new Map();
        this._active = null;

        this._status = new StatusWatcher(island, settings);
        this._osd = new OsdOverride(island, settings);
        this._drop = new DropWatcher(island, uris => this._widgets.get('shelf')?.addUris(uris));
        this._reminders = new Reminders(island, settings);
        this._liveWatcher = new LiveWatcher(island, settings, uris => this._widgets.get('shelf')?._add(uris, null, true));

        this._tabs = new TabBar();
        this._tabs.connect('activate', (_t, id) => {
            if (id === 'settings') {
                this._island.collapse();
                this._extension.openPreferences();
                return;
            }
            this.showTab(id);
        });
        island.setTabs(this._tabs);

        island.peekProvider = () => this._compactOwner()?.peekText?.() ?? null;
        island.onExpand = () => {
            // раскрываем там, где «живой» виджет (таймер, музыка), иначе — на последней странице
            const live = this._live();
            const owner = this._island.expandTarget === 'bubble' && live[1] ? live[1] : live[0];
            const last = this._settings.get_string('active-tab');
            this.showTab(owner ? this._pageFor(owner.id) : (this._pages().includes(last) ? last : 'home'), true);
        };
        island.onScroll = delta => this._nudgeVolume(delta);
        island.onSwipe = dir => {
            // по порядку в пилюле: главные, избранное (таймер, заметки…), «Виджеты»
            const ring = ['home', ...(this._widgets.has('shelf') ? ['tray'] : []), ...(this._favorites ?? []), 'widgets'];
            const cur = ring.includes(this._active) ? ring.indexOf(this._active) : ring.length - 1;
            this.showTab(ring[(cur + dir + ring.length) % ring.length]);
        };

        settings.connectObject('changed::widgets', () => this._build(),
            'changed::home-widgets', () => {
                if (this._active === 'home')
                    this.showTab('home', true);
            },
            'changed::shelf-files', () => this._syncBadge(),
            'changed::favorites', () => this._syncTabs(),
            'changed::widget-icons', () => this._rebuildGrid(), this);
        island.connectObject('state-changed', (_i, state) => {
            for (const w of this._widgets.values())
                w.onStateChanged?.(state);
        }, this);
        Main.sessionMode.connectObject('updated', () => this._syncLock(), this);

        this._addNewWidgets();
        this._build();
        this._syncLock();
    }

    // ------------------------------------------------------------------ виджеты

    _ctx(id) {
        return {
            id,
            island: this._island,
            settings: this._settings,
            compactChanged: () => this._updateCompact(),
            relayout: () => this._island.relayout(),
            showTab: tab => {
                this._island.expand();
                this.showTab(this._pageFor(tab));
            },
            // виджет появился/спрятался на «Главной» (текст песни нашёлся или нет)
            homeChanged: () => {
                if (this._active === 'home' && this._island.state === 'expanded')
                    this.showTab('home', true);
            },
        };
    }

    /** Новые виджеты из обновления включаются один раз; выключенные пользователем не трогаем. */
    _addNewWidgets() {
        const seen = this._settings.get_strv('seen-widgets');
        const fresh = WIDGETS.map(w => w.id).filter(id => !seen.includes(id));
        if (!fresh.length)
            return;
        this._settings.set_strv('seen-widgets', [...seen, ...fresh]);
        const on = this._settings.get_strv('widgets');
        // виджеты, которым нужен интернет (тексты песен), сами не включаются
        const auto = fresh.filter(id => !on.includes(id) && !WIDGETS.find(w => w.id === id)?.optIn);
        if (auto.length)
            this._settings.set_strv('widgets', [...on, ...auto]);
    }

    _build() {
        this._destroyWidgets();
        for (const id of this._settings.get_strv('widgets')) {
            const Cls = CLASSES[id];
            if (!Cls || this._widgets.has(id))
                continue;
            try {
                const w = new Cls(this._ctx(id));
                w.id = id;
                this._widgets.set(id, w);
            } catch (e) {
                logError(e, `droplet: widget ${id}`);
            }
        }
        this._buildLayout();
        this._updateCompact();
    }

    /** Виджеты, которые можно показывать сейчас (на экране блокировки — только безопасные). */
    _visible() {
        return [...this._widgets.values()]
            .filter(w => !this._island.locked || w.lockSafe)
            .map(w => w.id);
    }

    /** Виджеты «Главной» (не больше четырёх). На экране блокировки — плеер и таймер. */
    _homeIds() {
        const visible = this._visible().filter(id => id !== 'shelf');
        if (this._island.locked) {
            // на экране блокировки — плеер и запущенные таймеры
            return visible.filter(id => id === 'media' ||
                (['pomodoro', 'awake'].includes(id) && (this._widgets.get(id).compactPriority?.() ?? 0) > 0)).slice(0, 2);
        }
        return this._settings.get_strv('home-widgets')
            .filter(id => visible.includes(id) && !this._widgets.get(id).hideOnHome?.()).slice(0, 4);
    }

    _pages() {
        const pages = ['home'];
        if (this._widgets.has('shelf') && !this._island.locked)
            pages.push('tray');
        pages.push('widgets', ...this._visible().filter(id => id !== 'shelf'));
        return pages;
    }

    /** Где показывать виджет: полка — на своей странице, виджет с «Главной» — там, иначе — отдельно. */
    _pageFor(id) {
        if (id === 'shelf' || id === 'tray')
            return 'tray';
        if (id === 'home' || id === 'widgets')
            return id;
        return this._homeIds().includes(id) ? 'home' : id;
    }

    _buildLayout() {
        const root = vbox({style_class: 'droplet-layout'});
        this._pageBin = new St.Bin({style_class: 'droplet-page', x_align: Clutter.ActorAlign.CENTER});
        root.add_child(this._pageBin);
        this._home = new St.BoxLayout({style_class: 'droplet-home'});
        this._grid = this._buildGrid();
        this._island.setExpandedContent(root);
        this._syncTabs();
    }

    /** Страница «Виджеты»: значки всех включённых виджетов. */
    _buildGrid() {
        const grid = vbox({style_class: 'droplet-grid'});
        let row = null;
        this._visible().filter(id => id !== 'shelf').forEach((id, i) => {
            if (i % 4 === 0) {
                row = new St.BoxLayout({style_class: 'droplet-grid-row'});
                grid.add_child(row);
            }
            const meta = WIDGETS.find(x => x.id === id);
            const b = new St.Button({style_class: 'droplet-grid-item', can_focus: true});
            const box = vbox({x_align: Clutter.ActorAlign.CENTER});
            // цветной значок в духе iOS (icons/apps/<id>.svg); если такого нет — символ на цветной плитке
            const sub = this._settings.get_string('widget-icons') === 'color' ? '' : 'clear/';
            const app = Gio.File.new_for_path(`${this._extension.path}/icons/apps/${sub}${id}.svg`);
            box.add_child(app.query_exists(null)
                ? new St.Icon({gicon: new Gio.FileIcon({file: app}), style_class: 'droplet-grid-app', x_align: Clutter.ActorAlign.CENTER})
                : new St.Icon({icon_name: meta?.icon ?? 'view-grid-symbolic', style_class: `droplet-grid-icon ${id}`, x_align: Clutter.ActorAlign.CENTER}));
            const label = new St.Label({text: meta?.short ?? meta?.title ?? id, style_class: 'droplet-grid-label', x_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.ellipsize = 3;
            box.add_child(label);
            b.set_child(box);
            b.connect('clicked', () => this.showTab(id));
            row.add_child(b);
        });
        if (!row)
            grid.add_child(new St.Label({text: 'Включите виджеты в настройках капли', style_class: 'droplet-dim'}));
        return grid;
    }

    /** Собрать «Главную»: страницы виджетов рядом, между ними — тонкие разделители. */
    _fillHome() {
        const ids = this._homeIds();
        // уже собрана из тех же виджетов — не трогаем: перестановка актёров заново считает их стили
        const pages = ids.map(id => this._widgets.get(id).page);
        const current = this._home.get_children().filter(c => c._dropletPage);
        if (current.length === pages.length && current.every((c, i) => c === pages[i]) && (ids.length || this._home.get_n_children()))
            return;
        for (const child of this._home.get_children()) {
            if (child._dropletPage)
                this._home.remove_child(child);
            else
                child.destroy();
        }
        ids.forEach((id, i) => {
            if (i > 0)
                this._home.add_child(new St.Widget({style_class: 'droplet-divider', y_expand: true}));
            const page = this._widgets.get(id).page;
            page.get_parent()?.remove_child(page);
            page._dropletPage = true;
            page.opacity = 255;
            page.scale_x = page.scale_y = 1;
            this._home.add_child(page);
        });
        if (!ids.length) {
            this._home.add_child(new St.Label({
                text: 'Добавьте виджеты на «Главную» в настройках капли',
                style_class: 'droplet-dim droplet-home-empty',
            }));
        }
    }

    _syncTabs() {
        const items = [{id: 'home', icon: 'go-home-symbolic', title: 'Главная'}];
        if (this._widgets.has('shelf'))
            items.push({id: 'tray', icon: this._icon('droplet-tray-symbolic'), title: 'Полка'});
        // «Избранное» (как в Droppy): до двух виджетов прямо в пилюле — на расстоянии одного щелчка.
        // Они (и всё, что добавится потом) идут сразу за главными кнопками, а «Виджеты» и «Настройки»
        // закреплены справа, за чертой
        this._favorites = this._settings.get_strv('favorites')
            .filter(id => this._widgets.has(id) && id !== 'shelf').slice(0, 2);
        for (const id of this._favorites) {
            const meta = WIDGETS.find(x => x.id === id);
            items.push({id, icon: meta?.icon ?? 'starred-symbolic', title: meta?.title ?? id});
        }
        items.push({id: 'widgets', icon: 'view-app-grid-symbolic', title: 'Виджеты', separator: true});
        items.push({id: 'settings', icon: 'emblem-system-symbolic', title: 'Настройки'});
        this._tabs.setTabs(items);
        this._syncBadge();
        // на экране блокировки навигации нет: капля раскрывается сразу в плеер или таймер
        const showTabs = !this._island.locked;
        this._tabs.visible = showTabs;
        this._island.setTabs(showTabs ? this._tabs : null);
        const pages = this._pages();
        const last = this._settings.get_string('active-tab');
        const want = this._island.locked ? 'home'
            : pages.includes(this._active) ? this._active : pages.includes(last) ? last : 'home';
        this._active = null;
        this.showTab(want, true);
    }

    /** Значок из папки расширения (icons/), чтобы не зависеть от темы. */
    _icon(name) {
        return Gio.FileIcon.new(Gio.File.new_for_path(`${this._extension.path}/icons/${name}.svg`));
    }

    _syncBadge() {
        const n = this._settings.get_strv('shelf-files').length;
        this._tabs?.setBadge('tray', n);
    }

    _pageActor(id) {
        if (id === 'home') {
            this._fillHome();
            return this._home;
        }
        if (id === 'widgets')
            return this._grid;
        if (id === 'tray')
            return this._widgets.get('shelf')?.page ?? null;
        return this._widgets.get(id)?.page ?? null;
    }

    _widgetsOn(id) {
        if (id === 'home')
            return this._homeIds().map(x => this._widgets.get(x));
        if (id === 'tray')
            return [this._widgets.get('shelf')];
        return [this._widgets.get(id)].filter(Boolean);
    }

    /** Показать страницу: она плавно сменяется, а капля перетекает под её размер. */
    showTab(id, instant = false) {
        id = id === 'shelf' ? 'tray' : id;
        if (!this._pages().includes(id))
            return;
        if (this._active === id && this._pageBin.child && id !== 'home')
            return;
        for (const w of this._widgetsOn(this._active ?? ''))
            w?.onPageShown?.(false);
        this._active = id;
        if (!this._island.locked)
            this._settings.set_string('active-tab', id);
        // «Главную» собираем только в момент смены, чтобы не забрать виджет у ещё видимой страницы
        const page = id === 'home' ? this._home : this._pageActor(id);
        if (!page)
            return;
        const swap = () => {
            if (id === 'home')
                this._fillHome();
            if (this._pageBin.child !== page) {
                this._pageBin.set_child(null);
                if (page !== this._home && page.get_parent() === this._home) {
                    // виджет уходит с «Главной» на всю каплю — «Главную» потом соберём заново
                    this._home.remove_child(page);
                }
                page.get_parent()?.remove_child(page);
                if (page !== this._home)
                    page._dropletPage = false;
                this._pageBin.set_child(page);
            }
            page.remove_all_transitions();
            page.opacity = 255;
            page.scale_x = page.scale_y = 1;
            this._island.noteContentResize();
            this._island.relayout();
        };
        let old = this._pageBin.child;
        if (old === page)
            old = null;   // та же страница («Главная» пересобирается) — без затухания
        this._pageToken = (this._pageToken ?? 0) + 1;
        if (instant || !old || (old === page && id !== 'home') || this._island.state !== 'expanded') {
            swap();
        } else {
            // как в Droppy: старая страница гаснет, вырез перетекает, новая проявляется,
            // когда форма почти доросла (без пустого кадра и без обрезанного содержимого)
            const token = this._pageToken;
            old.remove_all_transitions();
            old.ease({
                opacity: 0, duration: 90, mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (token !== this._pageToken)
                        return;
                    old.opacity = 255;
                    swap();
                    this._island.revealExpanded();
                },
            });
        }
        // отдельный виджет открыт из сетки — подсвечиваем «Виджеты»
        this._tabs.setActive(['home', 'tray', 'widgets', ...(this._favorites ?? [])].includes(id) ? id : 'widgets');
        for (const w of this._widgetsOn(id))
            w?.onPageShown?.(true);
    }

    /** Живые виджеты по важности: первый — в вырезе, второй — пузырьком сбоку. */
    _live() {
        return [...this._widgets.values()]
            .filter(w => !this._island.locked || w.lockSafe)
            .map(w => ({w, p: w.compactPriority?.() ?? 0}))
            .filter(x => x.p > 0)
            .sort((a, b) => b.p - a.p)
            .map(x => x.w);
    }

    _compactOwner() {
        return this._live()[0] ?? null;
    }

    _updateCompact() {
        const [best, second] = this._live();
        this._island.setCompact(best?.compactLeading ?? null, best?.compactTrailing ?? null);
        this._island.setBubble(second?.bubble ?? null);
    }

    _nudgeVolume(delta) {
        const sink = Sound.defaultSink();
        if (!sink)
            return;
        const frac = Math.max(0, Math.min(1, Sound.streamFrac(sink) + 0.05 * Math.sign(delta)));
        Sound.setStreamFrac(sink, frac);
        this._island.showHud({icon: Sound.volumeIcon(frac), level: frac, label: `${Math.round(frac * 100)}`});
    }

    // ------------------------------------------------------------------ экран блокировки

    _syncLock() {
        const locked = Main.sessionMode.isLocked;
        if (locked === this._island.locked)
            return;
        this._island.locked = locked;
        this._island.collapse();
        this._grid?.destroy();
        this._grid = this._buildGrid();
        this._syncTabs();
        this._updateCompact();
    }

    /** Пересобрать меню «Виджеты» (сменился стиль значков); если оно открыто — показать заново. */
    _rebuildGrid() {
        const shown = this._active === 'widgets' && this._pageBin.child === this._grid;
        if (shown)
            this._pageBin.set_child(null);
        this._grid?.destroy();
        this._grid = this._buildGrid();
        if (shown) {
            this._active = null;
            this.showTab('widgets', true);
        }
    }

    // ------------------------------------------------------------------ служебное

    _destroyWidgets() {
        // сначала виджеты (они уничтожают свои страницы), потом пустая раскладка
        this._island.setCompact(null, null);
        this._island.setBubble(null);
        this._pageBin?.set_child(null);
        if (this._home) {
            for (const child of this._home.get_children())
                this._home.remove_child(child);
        }
        for (const w of this._widgets.values()) {
            try {
                w.destroy();
            } catch (e) {
                logError(e, 'droplet: destroy widget');
            }
        }
        this._widgets.clear();
        this._island.setExpandedContent(null);
        this._home?.destroy();
        this._grid?.destroy();
        this._home = this._grid = null;
        this._pageBin = null;
        this._active = null;
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._island.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._drop.destroy();
        this._liveWatcher.destroy();
        this._reminders.destroy();
        this._osd.destroy();
        this._status.destroy();
        this._island.setTabs(null);
        this._tabs.destroy();
        this._destroyWidgets();
        this._island.peekProvider = null;
        this._island.onExpand = null;
        this._island.onScroll = null;
        this._island.onSwipe = null;
    }
}
