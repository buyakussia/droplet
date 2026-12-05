import Cairo from 'cairo';

// Форма капли. Рисуется вручную (cairo), чтобы плавно перетекать между свёрнутым
// и раскрытым видом. Две формы: «вырез» (как у MacBook в Droppy) и «остров».
// Под раскрытой каплей — стеклянная пилюля навигации; в момент отрыва между ними
// тянется жидкая «перемычка», как у отрывающейся капли воды.

const lerp = (a, b, t) => a + (b - a) * t;

/**
 * @param {Cairo.Context} cr
 * @param {object} p
 *   width — ширина области рисования; height — высота тела капли;
 *   fillet — запас по бокам под «плечи» выреза;
 *   morph — 0: свёрнутая, 1: раскрытая;
 *   radius — радиус нижних углов раскрытой капли;
 *   wobble — «провисание» середины нижнего края в движении;
 *   tabs — {x, y, w, h} капелька вкладок или null;
 *   color — [r, g, b, a]; finish — 'black' | 'glass'; floating — форма «остров»
 */
export function drawDroplet(cr, p) {
    const {width, height, fillet, morph, radius, wobble, tabs, color, floating, finish, bubble, outline} = p;
    const ears = p.ears ?? fillet;
    const x0 = fillet, x1 = width - fillet;
    const w = x1 - x0;
    if (w <= 1 || height <= 1)
        return;
    const m = Math.max(0, Math.min(1, morph));

    if (floating)
        islandPath(cr, x0, x1, height, m, radius, wobble);
    else
        notchPath(cr, x0, x1, height, m, radius, wobble, ears);

    // тело капли: в раскрытом виде низ мягко растворяется, как у Droppy
    fillBody(cr, color, 0, height, m, finish, p.glassLevel ?? 0.35, p.glassAlpha ?? 0.62);
    if (outline) {
        // тонкая светлая кромка, чтобы чёрный вырез был виден на тёмных обоях
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(1);
        cr.stroke();
    } else {
        cr.newPath();
    }

    if (tabs && tabs.w > 2 && tabs.h > 2 && (tabs.alpha ?? 1) > 0.01)
        drawTabs(cr, tabs, height, w, p.tabsGlass);
    if (bubble)
        drawBubble(cr, bubble, x1, floating ? 3 : 0, color);
}

/**
 * Пузырёк второго события. Пока он близко к вырезу, между ними тянется жидкая перемычка;
 * у выреза он ещё и «приклеен» к верхнему краю экрана, как сам вырез.
 */
function drawBubble(cr, b, edge, top, color) {
    cr.newPath();
    cr.arc(b.cx, b.cy, b.r, 0, Math.PI * 2);
    cr.closePath();
    const gap = b.cx - b.r - edge;
    const reach = 5;   // в покое (зазор 6) перемычки нет — только в момент отрыва
    if (gap < reach) {
        const k = 1 - Math.max(0, gap) / reach;
        const neck = Math.max(1.5, b.r * 0.75 * k);
        const xa = edge - 2, xb = b.cx;
        const mid = (xa + xb) / 2;
        cr.moveTo(xa, b.cy - neck * 1.6);
        cr.curveTo(mid, b.cy - neck * 0.55, mid, b.cy - neck * 0.55, xb, b.cy - neck);
        cr.lineTo(xb, b.cy + neck);
        cr.curveTo(mid, b.cy + neck * 0.55, mid, b.cy + neck * 0.55, xa, b.cy + neck * 1.6);
        cr.closePath();
    }
    cr.setFillRule(0);
    cr.setSourceRGBA(...color);
    cr.fill();
}

/**
 * «Вырез», как в Droppy на MacBook: прилегает к верхнему краю экрана, вверху расходится
 * вогнутыми «плечами» в край, внизу скруглён. Свёрнутый — узкий, раскрытый — большие радиусы.
 */
function notchPath(cr, x0, x1, bottom, m, radius, wobble, fillet) {
    const w = x1 - x0;
    const ear = Math.min(fillet, lerp(8, 14, m), bottom / 2);
    const r = Math.min(lerp(10, radius, m), (bottom - ear) / 1.2, w / 2);
    cr.newPath();
    cr.moveTo(x0 - ear, 0);
    cr.arc(x0 - ear, ear, ear, -Math.PI / 2, 0);          // левое «плечо» уходит в край
    cr.lineTo(x0, bottom - r);
    cr.arcNegative(x0 + r, bottom - r, r, Math.PI, Math.PI / 2);
    // нижний край слегка «провисает» в движении — ощущение жидкости
    const midY = bottom + wobble;
    cr.curveTo(x0 + r + (w - 2 * r) * 0.25, midY, x1 - r - (w - 2 * r) * 0.25, midY, x1 - r, bottom);
    cr.arcNegative(x1 - r, bottom - r, r, Math.PI / 2, 0);
    cr.lineTo(x1, ear);
    cr.arc(x1 + ear, ear, ear, Math.PI, Math.PI * 1.5);   // правое «плечо»
    cr.closePath();
}

/** «Остров»: парит с отступом сверху и скруглён со всех сторон, как Dynamic Island. */
function islandPath(cr, x0, x1, height, m, radius, wobble) {
    const w = x1 - x0;
    const top = 3, bottom = height;
    const h = bottom - top;
    const pill = Math.min(h, w) / 2;
    const rTop = Math.min(lerp(pill, radius, m), h / 2, w / 2);
    const rBottom = Math.min(lerp(pill, radius, m), h / 2, w / 2);
    cr.newPath();
    cr.moveTo(x0 + rTop, top);
    cr.lineTo(x1 - rTop, top);
    cr.arc(x1 - rTop, top + rTop, rTop, -Math.PI / 2, 0);
    cr.lineTo(x1, bottom - rBottom);
    cr.arc(x1 - rBottom, bottom - rBottom, rBottom, 0, Math.PI / 2);
    const midY = bottom + wobble;
    cr.curveTo(x1 - rBottom - (w - 2 * rBottom) * 0.25, midY, x0 + rBottom + (w - 2 * rBottom) * 0.25, midY, x0 + rBottom, bottom);
    cr.arc(x0 + rBottom, bottom - rBottom, rBottom, Math.PI / 2, Math.PI);
    cr.lineTo(x0, top + rTop);
    cr.arc(x0 + rTop, top + rTop, rTop, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

/** Стеклянная пилюля навигации под каплей; в момент отрыва к ней тянется жидкая перемычка. */
function drawTabs(cr, tabs, bottom, w, glass = false) {
    cr.newPath();
    const r = tabs.h / 2;
    cr.moveTo(tabs.x + r, tabs.y);
    cr.lineTo(tabs.x + tabs.w - r, tabs.y);
    cr.arc(tabs.x + tabs.w - r, tabs.y + r, r, -Math.PI / 2, Math.PI / 2);
    cr.lineTo(tabs.x + r, tabs.y + tabs.h);
    cr.arc(tabs.x + r, tabs.y + r, r, Math.PI / 2, Math.PI * 1.5);
    cr.closePath();

    const gap = tabs.y - bottom;
    const reach = 9;
    if (gap > -tabs.h && gap < reach) {
        const k = 1 - Math.max(0, gap) / reach;
        const cx = tabs.x + tabs.w / 2;
        const neck = Math.max(2, Math.min(tabs.w, w) * 0.22 * k);
        const spread = neck * 1.9;
        const yTop = bottom - 1, yBot = tabs.y + 1;
        const mid = (yTop + yBot) / 2;
        cr.moveTo(cx - spread, yTop);
        cr.curveTo(cx - neck * 0.9, yTop, cx - neck * 0.55, mid, cx - neck * 0.6, mid);
        cr.curveTo(cx - neck * 0.55, mid, cx - neck * 0.9, yBot, cx - spread, yBot);
        cr.lineTo(cx + spread, yBot);
        cr.curveTo(cx + neck * 0.9, yBot, cx + neck * 0.55, mid, cx + neck * 0.6, mid);
        cr.curveTo(cx + neck * 0.55, mid, cx + neck * 0.9, yTop, cx + spread, yTop);
        cr.closePath();
    }
    const a = tabs.alpha ?? 1;
    cr.setFillRule(0);
    cr.setSourceRGBA(0.2, 0.2, 0.22, (glass ? 0.08 : 0.86) * a);
    cr.fill();
    // тонкая светлая кромка — «стекло»
    cr.newPath();
    // кромка — по середине пикселя, чтобы линия была чёткой, а не размазанной на два
    const ix = tabs.x + 0.5, iy = tabs.y + 0.5, iw = tabs.w - 1, ih = tabs.h - 1, ir = ih / 2;
    cr.moveTo(ix + ir, iy);
    cr.lineTo(ix + iw - ir, iy);
    cr.arc(ix + iw - ir, iy + ir, ir, -Math.PI / 2, Math.PI / 2);
    cr.lineTo(ix + ir, iy + ih);
    cr.arc(ix + ir, iy + ir, ir, Math.PI / 2, Math.PI * 1.5);
    cr.closePath();
    cr.setSourceRGBA(1, 1, 1, (glass ? 0 : 0.12) * a);   // у стекла кромку рисует шейдер
    cr.setLineWidth(1);
    cr.stroke();
}

function fillBody(cr, color, top, bottom, m, finish, level, glassAlpha = 0.62) {
    const [r, g, b, a] = color;
    const k = Math.max(0, Math.min(1, m));
    if (finish === 'glass' && k > 0.02 && level <= 0.001) {
        // остров из жидкого стекла: равномерно, без чёрного верха
        cr.setSourceRGBA(r, g, b, lerp(a, glassAlpha, k));
    } else if (finish === 'glass' && k > 0.02) {
        // «Dynamic Glass»: чёрное у края экрана, ниже переходит в полупрозрачное стекло
        const pat = new Cairo.LinearGradient(0, top, 0, bottom);
        pat.addColorStopRGBA(0, r, g, b, a);
        pat.addColorStopRGBA(Math.max(0.05, Math.min(0.9, level)), r, g, b, a);
        pat.addColorStopRGBA(1, 0.16, 0.16, 0.18, lerp(a, glassAlpha, k));
        cr.setSource(pat);
    } else {
        cr.setSourceRGBA(r, g, b, a);
    }
    cr.setFillRule(0);
    cr.fillPreserve();
}
