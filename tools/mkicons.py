# Цветные значки виджетов в духе iOS: «сквиркл» с градиентом, белый округлый символ, стеклянный блик.
import math, os
OUT = '/home/user/droplet/extension/icons/apps'

def squircle(n=5.0, r=50, c=50, steps=96):
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        ct, st = math.cos(t), math.sin(t)
        x = c + r * math.copysign(abs(ct) ** (2 / n), ct)
        y = c + r * math.copysign(abs(st) ** (2 / n), st)
        pts.append(f'{x:.2f},{y:.2f}')
    return 'M' + ' L'.join(pts) + ' Z'

SQ = squircle()

def stops(top, bottom):
    def one(off, c):
        if c.startswith('rgba'):
            r, g, b, a = c[5:-1].split(',')
            return f'<stop offset="{off}" stop-color="rgb({r},{g},{b})" stop-opacity="{a.strip()}"/>'
        return f'<stop offset="{off}" stop-color="{c}"/>'
    return one(0, top) + one(1, bottom)

CLEAR = False
ACCENTS = ['#e0245e', '#3d39c4', '#8e8bf0', '#ff3b30', '#3a3a3c', '#c7c7cc', '#ffd23a', '#f5b800', '#ffd60a', '#32d74b']

def clearify(svg):
    # белые символы, цветные детали — полупрозрачные (тёмные внутри белого, белые на стекле)
    for c in ACCENTS:
        svg = svg.replace(f'fill="{c}"', 'fill="#000" fill-opacity="0.32"').replace(f'stroke="{c}"', 'stroke="#fff"')
    return svg

def icon(name, top, bottom, glyph, plate=None):
    plate = plate or ''
    if CLEAR:
        top, bottom = 'rgba(255,255,255,0.22)', 'rgba(255,255,255,0.08)'
        glyph = clearify(glyph)
        plate = clearify(plate).replace('fill="#000" fill-opacity="0.32"', 'fill="#fff" fill-opacity="0.16"')
        if name in ('calendar', 'notes', 'weather'):
            glyph = glyph.replace('fill="#000" fill-opacity="0.32"', 'fill="#fff" fill-opacity="0.85"')
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">{stops(top, bottom)}</linearGradient>
<linearGradient id="gloss" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="0.30"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.04"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="0.75"/><stop offset="0.45" stop-color="#fff" stop-opacity="0.12"/><stop offset="1" stop-color="#fff" stop-opacity="0.45"/></linearGradient>
<clipPath id="clip"><path d="{SQ}"/></clipPath>
</defs>
<path d="{SQ}" fill="url(#bg)"/>
<g clip-path="url(#clip)">{plate}</g>
<g>{glyph}</g>
<path d="{SQ}" fill="url(#gloss)"/>
<path d="{SQ}" fill="none" stroke="url(#rim)" stroke-width="1.6" transform="translate(50 50) scale(0.984) translate(-50 -50)"/>
</svg>'''
    out = os.path.join(OUT, 'clear') if CLEAR else OUT
    os.makedirs(out, exist_ok=True)
    open(os.path.join(out, name + '.svg'), 'w').write(svg)

def build():
    W = '#fff'
    # музыка — нота
    icon('media', '#ff6680', '#f5203c',
         f'<path d="M62 22 L62 60 A10 9 0 1 1 56 51.5 L56 34 L42 37.5 L42 67 A10 9 0 1 1 36 58.5 L36 30 Z" fill="{W}"/>')
    # текст песни — облачко с цитатой и строками
    icon('lyrics', '#ff7aa2', '#e0245e',
         f'<path d="M28 28 h44 a8 8 0 0 1 8 8 v24 a8 8 0 0 1 -8 8 h-22 l-12 10 v-10 h-10 a8 8 0 0 1 -8 -8 v-24 a8 8 0 0 1 8 -8 z" fill="{W}"/>'
         '<rect x="32" y="38" width="36" height="5" rx="2.5" fill="#e0245e"/><rect x="32" y="50" width="26" height="5" rx="2.5" fill="#e0245e"/>')
    # календарь — белая плитка, красная шапка, сетка дней
    dots = ''.join(f'<circle cx="{30 + 10 * (i % 5)}" cy="{52 + 10 * (i // 5)}" r="3.2" fill="{"#ff3b30" if i == 7 else "#3a3a3c"}"/>' for i in range(15))
    icon('calendar', '#ffffff', '#ececf1', dots, plate='<rect x="0" y="0" width="100" height="36" fill="#ff3b30"/><rect x="30" y="16" width="40" height="6" rx="3" fill="#fff" fill-opacity="0.9"/>')
    # погода — солнце за облаком
    icon('weather', '#56b4ff', '#1f6fe0',
         '<circle cx="40" cy="40" r="14" fill="#ffd60a"/>'
         f'<path d="M36 72 a13 13 0 0 1 1 -26 a17 17 0 0 1 32 4 a11 11 0 0 1 3 22 z" fill="{W}"/>')
    # звук — динамик и волны
    icon('audio', '#5ad1ff', '#1b8fd8',
         f'<path d="M24 42 h10 l16 -13 v42 l-16 -13 h-10 a3 3 0 0 1 -3 -3 v-10 a3 3 0 0 1 3 -3 z" fill="{W}"/>'
         f'<path d="M58 40 a14 14 0 0 1 0 20" stroke="{W}" stroke-width="5.5" fill="none" stroke-linecap="round"/>'
         f'<path d="M66 32 a25 25 0 0 1 0 36" stroke="{W}" stroke-width="5.5" fill="none" stroke-linecap="round"/>')
    # буфер — планшет с листом
    icon('clipboard', '#9e9bff', '#5b57e8',
         f'<rect x="28" y="24" width="44" height="54" rx="8" fill="{W}"/>'
         '<rect x="40" y="19" width="20" height="11" rx="4" fill="#3d39c4"/>'
         '<rect x="36" y="42" width="28" height="4.5" rx="2.2" fill="#8e8bf0"/><rect x="36" y="52" width="28" height="4.5" rx="2.2" fill="#8e8bf0"/><rect x="36" y="62" width="18" height="4.5" rx="2.2" fill="#8e8bf0"/>')
    # заметки — белая плитка с жёлтой шапкой и линиями
    lines = ''.join(f'<rect x="20" y="{50 + 11 * i}" width="60" height="2.2" rx="1.1" fill="#c7c7cc"/>' for i in range(4))
    icon('notes', '#ffffff', '#f2f2f5', lines, plate='<rect x="0" y="0" width="100" height="34" fill="#ffd23a"/><rect x="0" y="30" width="100" height="4" fill="#f5b800"/>')
    # таймер — циферблат со стрелкой
    icon('pomodoro', '#ffb84d', '#ff7f0a',
         f'<circle cx="50" cy="54" r="24" fill="none" stroke="{W}" stroke-width="6"/>'
         f'<rect x="44" y="20" width="12" height="7" rx="3" fill="{W}"/>'
         f'<path d="M50 54 L50 39" stroke="{W}" stroke-width="5.5" stroke-linecap="round"/><circle cx="50" cy="54" r="4" fill="{W}"/>')
    # не спать — чашка кофе с паром
    icon('awake', '#8a87ff', '#4844d8',
         f'<path d="M26 44 h40 v14 a16 16 0 0 1 -16 16 h-8 a16 16 0 0 1 -16 -16 z" fill="{W}"/>'
         f'<path d="M66 48 h4 a8 8 0 0 1 0 16 h-5" stroke="{W}" stroke-width="5" fill="none"/>'
         f'<path d="M38 36 q-4 -6 0 -12 M48 36 q-4 -6 0 -12" stroke="{W}" stroke-width="4" fill="none" stroke-linecap="round"/>')
    # система — график нагрузки
    icon('system', '#48484a', '#1c1c1e',
         '<path d="M18 62 L32 62 L40 40 L50 72 L60 30 L68 62 L82 62" stroke="#32d74b" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>')


build()
CLEAR = True
build()
print(sorted(os.listdir(OUT)), sorted(os.listdir(OUT + '/clear')))
