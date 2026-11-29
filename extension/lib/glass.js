// Настоящее стекло под раскрытой каплей: размытие того, что за ней (обои, окна), как Liquid Glass.
//
// Эффект размытия GNOME (Shell.BlurEffect) умеет только прямоугольники, поэтому область со
// скруглёнными нижними углами собирается из полос «лесенкой» (каждая чуть уже предыдущей),
// так что размытие не вылезает за скругление. Размытие дорогое при смене размера (кадровые буферы
// пересоздаются), поэтому оно включается, когда капля остановилась, и плавно проявляется;
// во время движения капля остаётся просто полупрозрачной.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

const STEPS = 7;   // полос на скругление (меньше — заметна «лесенка» в углах)

export class Glass {
    constructor(parent, below) {
        this.actor = new St.Widget({layout_manager: new Clutter.FixedLayout(), opacity: 0, visible: false});
        parent.insert_child_below(this.actor, below);
        this._strips = [];
        this._key = null;
        this._on = false;
    }

    _strip(i) {
        while (this._strips.length <= i) {
            const s = new St.Widget();
            try {
                s.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, radius: 36, brightness: 0.72}));
            } catch (e) {
                // старые версии называли радиус sigma
                s.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, sigma: 18, brightness: 0.72}));
            }
            this.actor.add_child(s);
            this._strips.push(s);
        }
        return this._strips[i];
    }

    /**
     * Показать стекло в прямоугольнике x, top…bottom шириной w со скруглением r внизу.
     * Вызывать, когда капля в покое; hide() — как только она снова двинулась.
     */
    show(x, top, w, bottom, r) {
        // границы считаются сразу в целых пикселях, чтобы полосы стыковались вплотную:
        // щель даже в 1 пиксель видна как резкая линия неразмытого фона
        x = Math.round(x);
        w = Math.round(w);
        top = Math.round(top);
        bottom = Math.round(bottom);
        const flat = Math.round(bottom - r);
        const rects = [];
        if (flat > top)
            rects.push([x, top, w, flat - top]);
        let y0 = Math.max(top, flat);
        for (let i = 1; i <= STEPS; i++) {
            const y1 = Math.round(flat + r * i / STEPS);
            if (y1 <= y0)
                continue;
            // по нижней кромке полосы — чтобы полоса не выходила за дугу
            const dy = y1 - (bottom - r);
            const inset = Math.ceil(r - Math.sqrt(Math.max(0, r * r - dy * dy)));
            rects.push([x + inset, y0, w - 2 * inset, y1 - y0]);
            y0 = y1;
        }
        const key = rects.map(r4 => r4.map(Math.round).join(',')).join(';');
        if (key !== this._key) {
            this._key = key;
            rects.forEach((r4, i) => {
                const s = this._strip(i);
                const [rx, ry, rw, rh] = r4;
                s.set_position(rx, ry);
                s.set_size(Math.max(1, rw), Math.max(1, rh));
                s.visible = true;
            });
            for (let i = rects.length; i < this._strips.length; i++)
                this._strips[i].visible = false;
        }
        if (!this._on) {
            this._on = true;
            this.actor.visible = true;
            this.actor.remove_all_transitions();
            this.actor.ease({opacity: 255, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    hide() {
        if (!this._on)
            return;
        this._on = false;
        this.actor.remove_all_transitions();
        this.actor.opacity = 0;
        this.actor.visible = false;
    }

    destroy() {
        this.actor.destroy();
        this._strips = [];
    }
}
