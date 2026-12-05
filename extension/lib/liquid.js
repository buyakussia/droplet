// Жидкое стекло (Liquid Glass) под раскрытой каплей.
//
// Как устроено:
//   • под каплей лежит копия того, что за ней (клон группы окон GNOME — окна и обои), размытая эффектом
//     GNOME в режиме ACTOR — он кэширует результат и пересчитывается, только когда там что-то меняется;
//   • поверх — свой шейдер (Clutter.ShaderEffect; в GNOME 46–50 — исходник GLSL, в 51 — фрагмент
//     Cogl.Snippet, см. liquidEffectClass): точная форма капли по SDF скруглённого прямоугольника
//     (никаких «лесенок» и швов), у кромки — линза (фон смещается внутрь по профилю четверти окружности,
//     как через толстое стекло), лёгкое радужное расслоение, светлый блик по краю, насыщенность и тонировка;
//   • слой фиксированного размера (ширина монитора × MAX_H), форма передаётся в шейдер числами — кадровые
//     буферы не пересоздаются, поэтому стекло не нужно гасить во время анимации.
// Под стеклом — все окна с обоями (клон группы окон) или, если это выключено, только обои.
// С окнами размытие пересчитывается, когда под каплей что-то меняется (например, играет видео).

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_H = 720;   // больше раскрытая капля не бывает
const MAX_W = 1400;  // и шире тоже: размытие считается только по этой области, а не по всему экрану

const GLSL_DECL = `
uniform float u_x, u_y, u_w, u_h, u_r, u_sw, u_sh, u_alpha;
uniform float u_px, u_py, u_pw, u_ph, u_palpha;   // пилюля навигации (u_pw = 0 — нет)
uniform float u_thick;   // «толщина» стекла у кромки, пикселей (сила преломления)
uniform float u_light;   // откуда падает свет, радианы (0 — сверху, по часовой)
uniform float u_tint;    // затемнение: 0 — прозрачное стекло, больше — темнее (матовое)
uniform float u_tintl;   // добавка затемнения над ярким фоном (чтобы белый текст читался)
uniform float u_rt, u_ext;   // скругление сверху и продление вверх (у выреза верх уходит в чёрное)
uniform float u_rim;     // яркость блика по кромке

// SDF скруглённого прямоугольника; rt — скругление сверху, rb — снизу
float sdBox(vec2 p, vec2 b, float rt, float rb) {
    float r = p.y > 0.0 ? rb : rt;
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// Одна стеклянная форма: преломление по закону Снелла у кромки, блик, тонировка.
// Возвращает цвет (premultiplied) с прозрачностью.
// th — толщина кромки (сила линзы), disp — дисперсия, tint — добавка затемнения
vec4 glassAt(vec2 px, vec2 size, vec2 c, vec2 b, float rt, float rb, float alpha, float th, float disp, float tint, float gl) {
    float d = sdBox(px - c, b, rt, rb);
    float a = 1.0 - smoothstep(-0.7, 0.7, d);
    if (a <= 0.001)
        return vec4(0.0);
    float band = max(th * 1.15, 1.0);
    // направление кромки — по контуру со скруглением не меньше полосы линзы (без «складки» в углах)
    float rnt = rt > 0.5 ? max(rt, band) : 0.0;
    float rnb = max(rb, band);
    float e = 1.5;
    vec2 n2 = vec2(sdBox(px - c + vec2(e, 0.0), b, rnt, rnb) - sdBox(px - c - vec2(e, 0.0), b, rnt, rnb),
                   sdBox(px - c + vec2(0.0, e), b, rnt, rnb) - sdBox(px - c - vec2(0.0, e), b, rnt, rnb));
    n2 = n2 / max(length(n2), 1e-4);
    // кромка — скруглённый край толстого стекла: высота по четверти окружности
    float s = clamp(-d / band, 0.0, 1.0);
    float k1 = 1.0 - s;
    float slope = k1 / max(sqrt(1.0 - k1 * k1), 0.1);
    vec3 N = normalize(vec3(n2 * slope, 1.0));
    vec3 T = refract(vec3(0.0, 0.0, -1.0), N, 1.0 / 1.5);
    float depth = th * (0.4 + 0.9 * (1.0 - s));
    vec2 off = (T.xy / max(-T.z, 0.2)) * depth;
    // лёгкое увеличение всей формы — как у линзы
    vec2 mag = (px - c) * 0.025;
    vec2 uv = (px + off - mag) / size;
    vec2 dv = off * disp / size;
    vec3 col = vec3(SAMPLE(uv - dv).r, SAMPLE(uv).g, SAMPLE(uv + dv).b);
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, 1.35) * 1.03;
    // затемнение — сильнее над ярким фоном, чтобы белый текст в капле читался
    col = mix(col, vec3(0.03, 0.03, 0.04), clamp(u_tint + tint + u_tintl * l, 0.0, 0.85));
    // свет: тонкая яркая кромка (ярче на стороне к источнику), мягкое внутреннее свечение, Френель
    // у пилюли свет строго сверху: кромка одинаковая слева и справа (диагональный свет делал её кривой)
    vec2 Ld = gl > 0.5 ? vec2(sin(u_light), -cos(u_light)) : vec2(0.0, -1.0);
    float facing = dot(n2, Ld);
    float lit = 0.35 + 0.65 * max(facing, 0.0) + 0.25 * max(-facing, 0.0);
    float rim = (1.0 - smoothstep(0.0, 1.6, -d)) * lit;
    float inner = (1.0 - smoothstep(0.0, 10.0, -d)) * 0.16 * lit * (0.4 + 0.6 * gl);
    // gl — сила объёмного блика (Френель и отражение): у низкой пилюли он ложится второй линией у края
    float fres = pow(1.0 - max(N.z, 0.0), 3.0) * 0.35 * lit * gl;
    vec3 L = normalize(vec3(Ld, 0.8));
    float spec = pow(max(reflect(-L, N).z, 0.0), 30.0) * (1.0 - s) * 0.45 * gl;
    float hl = clamp((rim * 0.9 + inner + fres + spec) * u_rim, 0.0, 1.0);
    col = 1.0 - (1.0 - col) * (1.0 - hl);
    float aa = a * alpha;
    return vec4(col * aa, aa);
}
`;

const GLSL_BODY = `
    vec2 size = vec2(u_sw, u_sh);
    vec2 px = cogl_tex_coord0_in.xy * size;
    // капля: верх продлён вверх (он уходит в непрозрачную часть), скругление только снизу
    vec2 b = vec2(u_w, u_h + u_ext) * 0.5;
    vec2 c = vec2(u_x, u_y - u_ext) + b;
    vec4 o = glassAt(px, size, c, b, u_rt, u_r, u_alpha, u_thick, 0.07, 0.0, 1.0);
    // пилюля навигации — стеклянная «таблетка»: она низкая, поэтому линза тоньше (иначе всё под ней
    // искажено и в радужных разводах), почти без дисперсии и чуть темнее, чтобы иконки читались
    if (u_pw > 1.0 && u_palpha > 0.001) {
        vec2 pb = vec2(u_pw, u_ph) * 0.5;
        float pth = min(u_thick * 0.55, pb.y * 0.5);
        vec4 p2 = glassAt(px, size, vec2(u_px, u_py) + pb, pb, pb.y, pb.y, u_palpha, pth, 0.03, 0.14, 0.0);
        o = p2 + o * (1.0 - p2.a);
    }
    cogl_color_out = o;
`;

function floatValue(x) {
    const v = new GObject.Value();
    v.init(GObject.TYPE_FLOAT);
    v.set_float(x);
    return v;
}

let EffectClass = null;

/**
 * Шейдер стекла — Clutter.ShaderEffect. Его API менялся: в GNOME 46–50 — исходник GLSL целиком
 * (set_shader_source; перечисление ShaderType убрано в 48 — не используем), в GNOME 51 — фрагмент
 * Cogl.Snippet (vfunc get_static_snippet). Класс создаётся при первом использовании под нужную версию,
 * чтобы ошибка не роняла всё расширение (тогда включается запасное размытие).
 */
function liquidEffectClass() {
    if (EffectClass)
        return EffectClass;
    const legacy = typeof Clutter.ShaderEffect.prototype.set_shader_source === 'function';
    const methods = {
        setUniforms(u) {
            for (const [k, v] of Object.entries(u))
                this.set_uniform_value(k, floatValue(v));
            this.queue_repaint();
        },
    };
    if (legacy) {
        const source = `uniform sampler2D tex;\n#define SAMPLE(uv) texture2D(tex, uv)\n${GLSL_DECL}\nvoid main() {${GLSL_BODY
            .replaceAll('cogl_tex_coord0_in', 'cogl_tex_coord_in[0]')}}\n`;
        EffectClass = GObject.registerClass(class LiquidEffect46 extends Clutter.ShaderEffect {
            _init() {
                super._init();
                this.set_shader_source(source);
                this.set_uniform_value('tex', 0);
            }

            setUniforms(u) {
                methods.setUniforms.call(this, u);
            }
        });
    } else {
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
            `#define SAMPLE(uv) texture2D(cogl_sampler0, uv)\n${GLSL_DECL}`, GLSL_BODY);
        EffectClass = GObject.registerClass(class LiquidEffect51 extends Clutter.ShaderEffect {
            vfunc_get_static_snippet() {
                return snippet;
            }

            setUniforms(u) {
                methods.setUniforms.call(this, u);
            }
        });
    }
    return EffectClass;
}

export class LiquidGlass {
    /** @param parent — капля; @param below — актёр, под которым лежит стекло (форма капли) */
    /**
     * @param opts.follow — слой не по центру монитора, а вокруг самой формы (для меню у края экрана);
     *   тогда координаты в show() — экранные, а родитель стоит в начале экрана
     */
    constructor(parent, below, settings, opts = {}) {
        this._settings = settings;
        this._follow = Boolean(opts.follow);
        this.actor = new St.Widget({layout_manager: new Clutter.FixedLayout(), visible: false, opacity: 0, reactive: false, clip_to_allocation: true});
        if (below?.get_parent() === parent)
            parent.insert_child_below(this.actor, below);
        else
            parent.add_child(this.actor);
        // что под стеклом: копия обоев и (по желанию) копии всех окон — каждое на своём месте и в
        // правильном порядке. Копию всей группы окон GNOME сделать нельзя (она не рисуется), поэтому
        // окна копируются по одному, как в обзоре GNOME. Окна заодно закрывают места, где GNOME
        // ради экономии не рисует обои под окнами.
        // держатель — размером ровно со слой стекла: размытие считается только по этой области
        this._holder = new St.Widget({layout_manager: new Clutter.FixedLayout(), reactive: false, clip_to_allocation: true});
        // внутри — копии в экранных координатах (сдвиг задаётся в show())
        this._inner = new Clutter.Actor({reactive: false});
        this._holder.add_child(this._inner);
        // свои обои через стандартный загрузчик GNOME: он сам грузит и подменяет картинку
        // (а в копии обоев GNOME были бы дыры там, где под окнами он их не рисует)
        this._bgBox = new Clutter.Actor({reactive: false, layout_manager: new Clutter.BinLayout()});   // обои растягиваются на весь монитор
        this._inner.add_child(this._bgBox);
        try {
            this._bgManager = new Background.BackgroundManager({
                container: this._bgBox, monitorIndex: Main.layoutManager.primaryIndex, controlPosition: false, vignette: false,
            });
        } catch (e) {
            logError(e, 'droplet: glass background');
            this._bgBox.add_child(new Clutter.Clone({source: Main.layoutManager._backgroundGroup, reactive: false}));
        }
        this._winClones = [];
        try {
            this._holder.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 14, brightness: 0.85}));
        } catch (e) {
            this._holder.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, sigma: 7, brightness: 0.85}));
        }
        this.actor.add_child(this._holder);
        this._syncBlur();
        const rebuild = () => this._queueRebuild();
        settings.connectObject('changed::glass-windows', rebuild, 'changed::glass-style', () => this._syncBlur(), this);
        global.display.connectObject('restacked', rebuild, 'window-created', rebuild, this);
        global.workspace_manager.connectObject('active-workspace-changed', rebuild, this);
        // анимация переключения рабочих столов: GNOME кладёт над окнами свою движущуюся картинку
        // (MonitorGroup — окна и обои обоих столов). Пока она есть, стекло показывает её копию — и едет
        // вместе с экраном, а не стоит застывшей картинкой
        Main.uiGroup.connectObject('child-added', (_g, c) => this._onUiChild(c, true),
            'child-removed', (_g, c) => this._onUiChild(c, false), this);
        this._swClones = new Map();
        global.window_manager.connectObject('map', rebuild, 'destroy', rebuild, 'minimize', rebuild,
            'unminimize', rebuild, 'switch-workspace', rebuild, this);
        this._rebuild();
        this._fx = new (liquidEffectClass())();
        this.actor.add_effect(this._fx);
        this._on = false;
    }

    /**
     * Показать стекло. Координаты — в системе капли; islandX/mon — где сама капля на экране.
     * x, top, w, bottom, r — область стекла и радиус нижних углов.
     */
    show(mon, islandX, x, top, w, bottom, r, alpha = 1, pill = null, island = false) {
        // слой: у капли — по центру монитора, не шире MAX_W, от верха экрана;
        // у меню — вокруг самой формы с запасом под линзу
        let lw, lh, left, layerTop;
        if (this._follow) {
            const pad = 40;
            left = Math.max(mon.x, Math.round(x - pad));
            layerTop = Math.max(mon.y, Math.round(top - pad));
            lw = Math.min(mon.x + mon.width - left, Math.round(w + 2 * pad));
            lh = Math.min(mon.y + mon.height - layerTop, Math.round(bottom - top + 2 * pad));
        } else {
            lw = Math.min(mon.width, MAX_W);
            lh = MAX_H;
            left = Math.round(mon.x + (mon.width - lw) / 2);   // экранная x слоя
            layerTop = mon.y;
        }
        const ox = left - islandX;
        const oy = this._follow ? layerTop : 0;
        const key = `${mon.x},${mon.y},${mon.width},${mon.height},${lw},${lh},${left},${layerTop}`;
        if (this._mon !== key) {
            this._mon = key;
            this.actor.set_size(lw, lh);
            this._holder.set_size(lw, lh);
            this._inner.set_position(-left, -layerTop);
            this._bgBox.set_position(mon.x, mon.y);
            this._bgBox.set_size(mon.width, mon.height);
            for (const c of this._bgBox.get_children())
                c.set_size(mon.width, mon.height);
        }
        this.actor.set_position(ox, oy);
        // копии окон перестраиваются, только пока стекло видно
        if (this._dirty)
            this._rebuild();
        this._fx.setUniforms({
            u_x: x - ox, u_y: top - oy, u_w: w, u_h: Math.max(1, bottom - top), u_r: r,
            u_sw: lw, u_sh: lh, u_alpha: alpha,
            u_thick: 26 * this._settings.get_int('glass-refraction') / 100,
            u_light: this._settings.get_int('glass-light-angle') * Math.PI / 180,
            // «прозрачное» — как у Apple: почти без затемнения, яркая кромка; «матовое» — темнее
            u_tint: this._clear() ? 0.03 : 0.4,
            u_tintl: this._clear() ? 0.3 : 0.32,
            // остров скруглён со всех сторон и целиком из стекла; у выреза верх уходит в чёрное
            u_rt: island ? r : 0, u_ext: island ? 0 : 80,
            u_rim: this._clear() ? 1.15 : 0.75,
            u_px: pill ? pill.x - ox : 0, u_py: pill ? pill.y : 0,
            u_pw: pill ? pill.w : 0, u_ph: pill ? pill.h : 0, u_palpha: pill ? pill.alpha : 0,
        });
        if (!this._on) {
            this._on = true;
            this.actor.visible = true;
            this.actor.remove_all_transitions();
            this.actor.ease({opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    hide() {
        if (!this._on)
            return;
        this._on = false;
        // сразу: если гасить медленно, стекло перестаёт следовать за формой и торчит из неё
        this.actor.remove_all_transitions();
        this.actor.opacity = 0;
        this.actor.visible = false;
    }

    _clear() {
        return this._settings.get_string('glass-style') !== 'frosted';
    }

    /** Размытие: у «прозрачного» совсем лёгкое, у «матового» — сильнее. */
    _syncBlur() {
        const fx = this._holder.get_effects().find(e => e instanceof Shell.BlurEffect);
        if (!fx)
            return;
        const radius = this._clear() ? 3 : 18;
        if ('radius' in fx)
            fx.radius = radius;
        else
            fx.sigma = radius / 2;
        // «прозрачное» не приглушает фон
        fx.brightness = this._clear() ? 1.0 : 0.85;
    }

    _onUiChild(child, added) {
        if (child?.constructor?.name !== 'MonitorGroup')
            return;
        if (added) {
            const clone = new Clutter.Clone({source: child, reactive: false});
            clone.add_constraint(new Clutter.BindConstraint({source: child, coordinate: Clutter.BindCoordinate.POSITION}));
            this._inner.add_child(clone);
            this._swClones.set(child, clone);
        } else {
            this._swClones.get(child)?.destroy();
            this._swClones.delete(child);
        }
        // пока идёт анимация — только она (в ней уже есть и обои, и окна)
        const switching = this._swClones.size > 0;
        this._bgBox.visible = !switching;
        for (const c of this._winClones)
            c.visible = !switching;
        if (!switching)
            this._queueRebuild();
    }

    _queueRebuild() {
        this._dirty = true;
        if (this._rebuildId || !this._on)
            return;   // стекло не видно — перестроим, когда покажется
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Копии видимых окон текущего рабочего стола, снизу вверх; каждая привязана к своему окну. */
    _rebuild() {
        this._dirty = false;
        for (const c of this._winClones)
            c.destroy();
        this._winClones = [];
        if (!this._settings.get_boolean('glass-windows'))
            return;
        // при переключении рабочих столов GNOME показывает и прячет окна только в конце анимации (до этого
        // рисует свои копии), а в старых версиях переносит окна в движущиеся контейнеры. Поэтому стекло
        // перестраивается, когда окно меняет видимость или контейнер, а окна не на своём месте пропускаются
        for (const a of this._watched ?? [])
            try {
                a.disconnectObject(this);
            } catch (e) {}
        this._watched = [];
        const group = global.window_group;
        const ws = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors()) {
            actor.connectObject('parent-set', () => this._queueRebuild(), 'notify::visible', () => this._queueRebuild(), this);
            this._watched.push(actor);
            const win = actor.meta_window;
            if (!win || win.minimized || !actor.visible || !win.located_on_workspace(ws) || actor.get_parent() !== group)
                continue;
            const clone = new Clutter.Clone({source: actor, reactive: false});
            // окно двигается — копия за ним (координаты окна — экранные, как у держателя)
            clone.add_constraint(new Clutter.BindConstraint({source: actor, coordinate: Clutter.BindCoordinate.POSITION}));
            this._inner.add_child(clone);
            clone.visible = !this._swClones?.size;
            this._winClones.push(clone);
        }
    }

    destroy() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Main.uiGroup.disconnectObject(this);
        for (const c of this._swClones?.values() ?? [])
            c.destroy();
        this._swClones?.clear();
        for (const a of this._watched ?? [])
            try {
                a.disconnectObject(this);
            } catch (e) {}
        this._watched = [];
        this._bgManager?.destroy();
        this._bgManager = null;
        this._settings.disconnectObject(this);
        this.actor.destroy();
    }
}
