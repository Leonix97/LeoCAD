import cairocffi as cairo, math, io
from PIL import Image, ImageFilter

S = 512
# Silueta: L con orejas de gato en la parte alta del trazo vertical
L = [(146, 424), (146, 104), (158, 50), (199, 98), (211, 98), (252, 50), (264, 104), (264, 316), (386, 316), (386, 424)]
EXT = (30, -24)          # extrusión (profundidad) hacia arriba-derecha
LIGHT = (-0.35, -1.0)
import os
EYES = os.environ.get('EYES', '1') == '1'    # luz desde arriba

def to_pil(s):
    b = io.BytesIO(); s.write_to_png(b); b.seek(0); return Image.open(b).convert('RGBA')

def layer(fn):
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, S, S); c = cairo.Context(s); fn(c); return to_pil(s)

def poly(c, pts):
    c.move_to(*pts[0])
    for p in pts[1:]: c.line_to(*p)
    c.close_path()

def area(pts):
    return sum(pts[i][0]*pts[(i+1)%len(pts)][1] - pts[(i+1)%len(pts)][0]*pts[i][1] for i in range(len(pts)))/2

def shade(base, k):
    return tuple(min(1, max(0, v*k)) for v in base)

def make(size, maskable, path):
    def bg(c):
        if maskable: c.rectangle(0, 0, S, S)
        else:
            r = 116
            c.new_sub_path(); c.arc(S-r, r, r, -math.pi/2, 0); c.arc(S-r, S-r, r, 0, math.pi/2)
            c.arc(r, S-r, r, math.pi/2, math.pi); c.arc(r, r, r, math.pi, 1.5*math.pi); c.close_path()
        g = cairo.LinearGradient(0, 0, 0, S)
        g.add_color_stop_rgb(0, 0.105, 0.180, 0.300); g.add_color_stop_rgb(1, 0.055, 0.095, 0.170)
        c.set_source(g); c.fill_preserve(); c.clip()
        rg = cairo.RadialGradient(300, 180, 20, 300, 180, 360)
        rg.add_color_stop_rgba(0, 0.35, 0.55, 0.95, 0.30); rg.add_color_stop_rgba(1, 0.35, 0.55, 0.95, 0)
        c.set_source(rg); c.paint()
        # rejilla de plano muy tenue
        c.set_source_rgba(1, 1, 1, 0.045); c.set_line_width(1.5)
        for i in range(16, S, 40):
            c.move_to(i, 0); c.line_to(i, S); c.move_to(0, i); c.line_to(S, i)
        c.stroke()
    img = layer(bg)

    def fx(c):
        if maskable:
            c.translate(256, 256); c.scale(0.78, 0.78); c.translate(-256, -256)
        c.translate(4, 16)

    def sh(c):
        fx(c); c.translate(14, 26)
        poly(c, L); c.set_source_rgba(0, 0.02, 0.08, 0.6); c.fill()
    img.alpha_composite(layer(sh).filter(ImageFilter.GaussianBlur(16)))

    def body(c):
        fx(c)
        ccw = area(L) > 0
        base = (0.96, 0.58, 0.20)  # ámbar
        faces = []
        n = len(L)
        for i in range(n):
            a, b = L[i], L[(i+1) % n]
            ex, ey = b[0]-a[0], b[1]-a[1]
            nx, ny = (ey, -ex) if ccw else (-ey, ex)
            ln = math.hypot(nx, ny); nx, ny = nx/ln, ny/ln
            if nx*EXT[0] + ny*EXT[1] <= 1e-6: continue
            lit = (nx*LIGHT[0] + ny*LIGHT[1]) / math.hypot(*LIGHT)
            k = 0.50 + 0.42*max(0, lit)
            faces.append((a, b, shade(base, k)))
        # rebanadas de atrás hacia adelante: la oclusión sale sola
        N = 80
        for j in range(N, 0, -1):
            t0, t1 = (j-1)/N, j/N
            for a, b, col in faces:
                q = [(a[0]+EXT[0]*t0, a[1]+EXT[1]*t0), (b[0]+EXT[0]*t0, b[1]+EXT[1]*t0),
                     (b[0]+EXT[0]*t1, b[1]+EXT[1]*t1), (a[0]+EXT[0]*t1, a[1]+EXT[1]*t1)]
                d = 1.0 - 0.22 * t1
                poly(c, q); c.set_source_rgb(*shade(col, d)); c.set_line_width(1.2); c.fill_preserve(); c.stroke()
        # oclusión suave donde el pie se une al trazo vertical
        foot_top = [L[7], L[8], (L[8][0]+EXT[0], L[8][1]+EXT[1]), (L[7][0]+EXT[0], L[7][1]+EXT[1])]
        c.save(); poly(c, foot_top); c.clip()
        ao = cairo.LinearGradient(L[7][0], 0, L[7][0]+70, 0)
        ao.add_color_stop_rgba(0, 0.15, 0.06, 0.0, 0.45); ao.add_color_stop_rgba(1, 0.15, 0.06, 0.0, 0)
        c.set_source(ao); c.paint(); c.restore()
        # cara frontal
        poly(c, L)
        g = cairo.LinearGradient(146, 50, 386, 424)
        g.add_color_stop_rgb(0, 1.00, 0.74, 0.32); g.add_color_stop_rgb(1, 0.93, 0.47, 0.17)
        c.set_source(g); c.fill()
        # bisel fino de luz en los bordes superiores/izquierdos
        c.set_line_width(3); c.set_line_join(cairo.LINE_JOIN_MITER)
        c.set_source_rgba(1, 0.93, 0.80, 0.55)
        c.move_to(*L[0])
        for p in L[1:7]: c.line_to(*p)
        c.stroke()
        c.move_to(*L[7]); c.line_to(*L[8]); c.stroke()
        # interior de las orejas
        c.set_source_rgba(0.80, 0.33, 0.12, 0.55)
        poly(c, [(160, 98), (165, 70), (188, 98)]); c.fill()
        poly(c, [(222, 98), (245, 70), (250, 98)]); c.fill()
        if EYES:
            # ojos almendrados, tranquilos
            for cx in (183, 227):
                c.move_to(cx-15, 160)
                c.curve_to(cx-8, 149, cx+8, 149, cx+15, 160)
                c.curve_to(cx+8, 171, cx-8, 171, cx-15, 160)
                c.close_path(); c.set_source_rgb(0.08, 0.13, 0.22); c.fill()
                c.arc(cx+4, 156.5, 2.6, 0, 2*math.pi); c.set_source_rgba(1, 1, 1, 0.85); c.fill()
            # nariz
            c.move_to(199, 176); c.line_to(211, 176); c.line_to(205, 183); c.close_path()
            c.set_source_rgb(0.62, 0.24, 0.12); c.fill()
    img.alpha_composite(layer(body))
    img.resize((size, size), Image.LANCZOS).save(path)

OUTDIR = os.environ.get('OUTDIR', 'icons')
for sz in (192, 512):
    make(sz, False, f'{OUTDIR}/icon-{sz}.png')
    make(sz, True, f'{OUTDIR}/maskable-{sz}.png')
make(64, False, f'{OUTDIR}/favicon-64.png')
print('ok')
