// Жидкое стекло (Liquid Glass) под раскрытой каплей.
//
// Как устроено:
//   • под каплей лежит копия того, что за ней (клон группы окон GNOME — окна и обои), размытая эффектом
//     GNOME в режиме ACTOR — он кэширует результат и пересчитывается, только когда там что-то меняется;
//   • поверх — свой шейдер (Clutter.ShaderEffect): точная форма капли по SDF скруглённого прямоугольника
//     (никаких «лесенок» и швов), у кромки — линза (фон смещается внутрь по профилю четверти окружности,
//     как через толстое стекло), лёгкое радужное расслоение, светлый блик по краю, насыщенность и тонировка;
//   • слой фиксированного размера (ширина монитора × MAX_H), форма передаётся в шейдер числами — кадровые
//     буферы не пересоздаются, поэтому стекло не нужно гасить во время анимации.
// Под стеклом — все окна с обоями (клон группы окон) или, если это выключено, только обои.
// С окнами размытие пересчитывается, когда под каплей что-то меняется (например, играет видео).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_H = 720;   // больше раскрытая капля не бывает

const GLSL = `
uniform sampler2D tex;
uniform float u_x, u_y, u_w, u_h, u_r, u_sw, u_sh, u_alpha;
uniform float u_thick;   // «толщина» стекла у кромки, пикселей (сила преломления)
uniform float u_light;   // откуда падает свет, радианы (0 — сверху, по часовой)

// SDF прямоугольника, скруглённого только снизу (верх капли уходит в непрозрачную часть)
float sdRB(vec2 p, vec2 b, float r) {
    r = p.y > 0.0 ? r : 0.0;
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
    vec2 size = vec2(u_sw, u_sh);
    vec2 px = cogl_tex_coord_in[0].xy * size;
    vec2 b = vec2(u_w, u_h) * 0.5;
    vec2 c = vec2(u_x, u_y) + b;
    // верхний край продлеваем вверх, чтобы у него не было ни линзы, ни блика
    vec2 bb = b + vec2(0.0, 40.0);
    vec2 cc = c - vec2(0.0, 40.0);
    float d = sdRB(px - cc, bb, u_r);
    float a = 1.0 - smoothstep(-0.7, 0.7, d);
    if (a <= 0.001) {
        cogl_color_out = vec4(0.0);
        return;
    }
    // Кромка — скруглённый край толстого стекла: высота поверхности по четверти окружности
    // h(s) = sqrt(1 - (1 - s)^2), s = 0 у самого края, 1 — там, где стекло уже плоское.
    float band = max(u_thick * 0.9, 1.0);
    // направление наружу от кромки — градиент SDF контура со скруглением не меньше полосы линзы:
    // иначе в углу, где низ переходит в бок, направление скачет и видна диагональная «складка»
    float rn = max(u_r, band);
    float e = 1.5;
    vec2 n2 = vec2(sdRB(px - cc + vec2(e, 0.0), bb, rn) - sdRB(px - cc - vec2(e, 0.0), bb, rn),
                   sdRB(px - cc + vec2(0.0, e), bb, rn) - sdRB(px - cc - vec2(0.0, e), bb, rn));
    n2 = n2 / max(length(n2), 1e-4);
    float s = clamp(-d / band, 0.0, 1.0);
    float k1 = 1.0 - s;
    float slope = k1 / max(sqrt(1.0 - k1 * k1), 0.12);      // dh/ds — у края круто, к середине ноль
    // нормаль поверхности: наклонена наружу тем сильнее, чем круче край
    vec3 N = normalize(vec3(n2 * slope, 1.0));
    // взгляд сверху вниз сквозь стекло; закон Снелла: воздух (1.0) → стекло (1.5)
    vec3 I = vec3(0.0, 0.0, -1.0);
    vec3 T = refract(I, N, 1.0 / 1.5);
    // смещение фона: луч проходит толщину стекла под углом преломления
    float depth = u_thick * (0.35 + 0.65 * (1.0 - s));
    vec2 off = (T.xy / max(-T.z, 0.2)) * depth;
    vec2 uv = (px + off) / size;
    // расслоение цветов: у синего коэффициент преломления чуть больше
    vec2 dv = off * 0.06 / size;
    vec3 col = vec3(texture2D(tex, uv - dv).r, texture2D(tex, uv).g, texture2D(tex, uv + dv).b);

    // насыщенность и яркость, затем тёмная тонировка под чёрную каплю
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, 1.3) * 1.04;
    col = mix(col, vec3(0.04, 0.04, 0.05), 0.42);

    // свет: блик ярче на гранях, обращённых к источнику; плюс отражение Френеля по краю
    vec2 Ld = vec2(sin(u_light), -cos(u_light));             // направление НА источник (экран: y вниз)
    vec3 L = normalize(vec3(Ld, 0.9));
    vec3 R = reflect(-L, N);
    float spec = pow(max(R.z, 0.0), 24.0) * (1.0 - s);
    float facing = max(dot(n2, Ld), 0.0);
    float fresnel = pow(1.0 - max(N.z, 0.0), 3.0);
    float rim = (1.0 - smoothstep(0.0, 1.8, -d)) * (0.25 + 0.75 * facing);
    float hl = clamp(spec * 0.5 + fresnel * (0.12 + 0.35 * facing) + rim * 0.55, 0.0, 1.0);
    col = 1.0 - (1.0 - col) * (1.0 - hl);
    float alpha = a * u_alpha;
    cogl_color_out = vec4(col * alpha, alpha);
}
`;

function floatValue(x) {
    const v = new GObject.Value();
    v.init(GObject.TYPE_FLOAT);
    v.set_float(x);
    return v;
}

const LiquidEffect = GObject.registerClass(class LiquidEffect extends Clutter.ShaderEffect {
    _init() {
        super._init({shader_type: Clutter.ShaderType.FRAGMENT_SHADER});
        this.set_shader_source(GLSL);
        this.set_uniform_value('tex', 0);
    }

    setUniforms(u) {
        for (const [k, v] of Object.entries(u))
            this.set_uniform_value(k, floatValue(v));
        this.queue_repaint();
    }
});

export class LiquidGlass {
    /** @param parent — капля; @param below — актёр, под которым лежит стекло (форма капли) */
    constructor(parent, below, settings) {
        this._settings = settings;
        this.actor = new St.Widget({layout_manager: new Clutter.FixedLayout(), visible: false, opacity: 0, reactive: false, clip_to_allocation: true});
        parent.insert_child_below(this.actor, below);
        // что под стеклом: копия обоев и (по желанию) копии всех окон — каждое на своём месте и в
        // правильном порядке. Копию всей группы окон GNOME сделать нельзя (она не рисуется), поэтому
        // окна копируются по одному, как в обзоре GNOME. Окна заодно закрывают места, где GNOME
        // ради экономии не рисует обои под окнами.
        this._holder = new Clutter.Actor({reactive: false});
        // копия обоев; GNOME не рисует обои под окнами, поэтому под ней — подложка цвета обоев,
        // чтобы там не было чёрных дыр (в режиме с окнами эти места закрыты копиями окон)
        this._bgBase = this._makeBackground();
        if (this._bgBase)
            this._holder.add_child(this._bgBase);
        this._bgClone = new Clutter.Clone({source: Main.layoutManager._backgroundGroup, reactive: false});
        this._holder.add_child(this._bgClone);
        this._winClones = [];
        try {
            this._holder.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 14, brightness: 0.85}));
        } catch (e) {
            this._holder.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, sigma: 7, brightness: 0.85}));
        }
        this.actor.add_child(this._holder);
        const rebuild = () => this._queueRebuild();
        settings.connectObject('changed::glass-windows', rebuild, this);
        global.display.connectObject('restacked', rebuild, 'window-created', rebuild, this);
        global.window_manager.connectObject('map', rebuild, 'destroy', rebuild, 'minimize', rebuild,
            'unminimize', rebuild, 'switch-workspace', rebuild, this);
        this._rebuild();
        this._fx = new LiquidEffect();
        this.actor.add_effect(this._fx);
        this._on = false;
    }

    /**
     * Показать стекло. Координаты — в системе капли; islandX/mon — где сама капля на экране.
     * x, top, w, bottom, r — область стекла и радиус нижних углов.
     */
    show(mon, islandX, x, top, w, bottom, r) {
        // слой: на всю ширину монитора от его левого края, сверху экрана
        const ox = mon.x - islandX;
        if (this._mon !== `${mon.x},${mon.y},${mon.width}`) {
            this._mon = `${mon.x},${mon.y},${mon.width}`;
            this.actor.set_size(mon.width, MAX_H);
            // копии — в координатах экрана: держатель стоит в начале экрана
            this._holder.set_position(-mon.x, -mon.y);
            this._holder.set_size(global.stage.width, global.stage.height);
        }
        this.actor.set_position(ox, 0);
        this._fx.setUniforms({
            u_x: x - ox, u_y: top, u_w: w, u_h: Math.max(1, bottom - top), u_r: r,
            u_sw: mon.width, u_sh: MAX_H, u_alpha: 1,
            u_thick: 26 * this._settings.get_int('glass-refraction') / 100,
            u_light: this._settings.get_int('glass-light-angle') * Math.PI / 180,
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
        this.actor.remove_all_transitions();
        this.actor.ease({
            opacity: 0, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._on)
                    this.actor.visible = false;
            },
        });
    }

    _makeBackground() {
        try {
            const idx = Main.layoutManager.primaryIndex;
            const mon = Main.layoutManager.primaryMonitor;
            const mgr = Main.layoutManager._bgManagers?.[idx];
            const src = mgr?.backgroundActor?.content?.background;
            if (!src)
                return null;
            const bg = new Meta.BackgroundActor({meta_display: global.display, monitor: idx, reactive: false});
            bg.content.set({background: src, vignette: false});
            bg.set_position(mon.x, mon.y);
            bg.set_size(mon.width, mon.height);
            // обои поменяли — берём новые
            mgr.connectObject('changed', () => {
                const b = mgr.backgroundActor?.content?.background;
                if (b)
                    bg.content.set({background: b});
            }, this);
            this._bgMgr = mgr;
            return bg;
        } catch (e) {
            logError(e, 'droplet: glass background');
            return null;
        }
    }

    _queueRebuild() {
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Копии видимых окон текущего рабочего стола, снизу вверх; каждая привязана к своему окну. */
    _rebuild() {
        for (const c of this._winClones)
            c.destroy();
        this._winClones = [];
        if (!this._settings.get_boolean('glass-windows'))
            return;
        const ws = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (!win || win.minimized || !actor.visible || !win.located_on_workspace(ws))
                continue;
            const clone = new Clutter.Clone({source: actor, reactive: false});
            // окно двигается — копия за ним (координаты окна — экранные, как у держателя)
            clone.add_constraint(new Clutter.BindConstraint({source: actor, coordinate: Clutter.BindCoordinate.POSITION}));
            this._holder.add_child(clone);
            this._winClones.push(clone);
        }
    }

    destroy() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        this._bgMgr?.disconnectObject(this);
        this._settings.disconnectObject(this);
        this.actor.destroy();
    }
}
