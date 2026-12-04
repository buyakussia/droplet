// Жидкое стекло (Liquid Glass) под раскрытой каплей.
//
// Как устроено:
//   • под каплей лежит копия обоев (клон группы фонов GNOME), размытая эффектом GNOME в режиме ACTOR —
//     он кэширует результат и пересчитывается только при смене обоев;
//   • поверх — свой шейдер (Clutter.ShaderEffect): точная форма капли по SDF скруглённого прямоугольника
//     (никаких «лесенок» и швов), у кромки — линза (фон смещается внутрь по профилю четверти окружности,
//     как через толстое стекло), лёгкое радужное расслоение, светлый блик по краю, насыщенность и тонировка;
//   • слой фиксированного размера (ширина монитора × MAX_H), форма передаётся в шейдер числами — кадровые
//     буферы не пересоздаются, поэтому стекло не нужно гасить во время анимации.
// Ограничение: под стеклом видны обои, а не окна.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_H = 720;   // больше раскрытая капля не бывает

const GLSL = `
uniform sampler2D tex;
uniform float u_x, u_y, u_w, u_h, u_r, u_sw, u_sh, u_alpha;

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
    // нормаль к кромке — градиент SDF
    float e = 1.0;
    vec2 n = vec2(sdRB(px - cc + vec2(e, 0.0), bb, u_r) - sdRB(px - cc - vec2(e, 0.0), bb, u_r),
                  sdRB(px - cc + vec2(0.0, e), bb, u_r) - sdRB(px - cc - vec2(0.0, e), bb, u_r));
    n = n / max(length(n), 1e-4);
    // линза: у самой кромки фон сильнее всего «затягивается» внутрь, к середине — ноль
    float band = 22.0;
    float t = clamp(-d / band, 0.0, 1.0);
    float prof = 1.0 - sqrt(t * (2.0 - t));
    vec2 off = -n * prof * band * 0.85;
    vec2 uv = (px + off) / size;
    vec2 dv = off * 0.07 / size;
    vec3 col = vec3(texture2D(tex, uv + dv).r, texture2D(tex, uv).g, texture2D(tex, uv - dv).b);
    // насыщенность и яркость, затем тёмная тонировка под чёрную каплю
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, 1.3) * 1.04;
    col = mix(col, vec3(0.04, 0.04, 0.05), 0.42);
    // светлый блик по кромке, сильнее снизу
    float rim = 1.0 - smoothstep(0.0, 2.2, -d);
    float glow = (1.0 - smoothstep(0.0, 9.0, -d)) * 0.25;
    float k = (rim * 0.55 + glow) * (0.45 + 0.55 * max(n.y, 0.0));
    col = 1.0 - (1.0 - col) * (1.0 - k);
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
    constructor(parent, below) {
        this.actor = new St.Widget({layout_manager: new Clutter.FixedLayout(), visible: false, opacity: 0, reactive: false, clip_to_allocation: true});
        parent.insert_child_below(this.actor, below);
        this._clone = new Clutter.Clone({source: Main.layoutManager._backgroundGroup, reactive: false});
        try {
            this._clone.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 40, brightness: 0.85}));
        } catch (e) {
            this._clone.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, sigma: 20, brightness: 0.85}));
        }
        this.actor.add_child(this._clone);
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
            this._clone.set_position(-mon.x, -mon.y);
        }
        this.actor.set_position(ox, 0);
        this._fx.setUniforms({
            u_x: x - ox, u_y: top, u_w: w, u_h: Math.max(1, bottom - top), u_r: r,
            u_sw: mon.width, u_sh: MAX_H, u_alpha: 1,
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

    destroy() {
        this.actor.destroy();
    }
}
