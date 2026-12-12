import cairocffi as cairo, math
def draw(size, maskable, path):
    s = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    c = cairo.Context(s)
    k = size / 512.0
    c.scale(k, k)
    if maskable:
        c.rectangle(0, 0, 512, 512)
    else:
        r = 112
        c.new_sub_path(); c.arc(512-r, r, r, -math.pi/2, 0); c.arc(512-r, 512-r, r, 0, math.pi/2); c.arc(r, 512-r, r, math.pi/2, math.pi); c.arc(r, r, r, math.pi, 1.5*math.pi); c.close_path()
    g = cairo.LinearGradient(0, 0, 512, 512); g.add_color_stop_rgb(0, 0.09, 0.13, 0.19); g.add_color_stop_rgb(1, 0.07, 0.20, 0.36)
    c.set_source(g); c.fill()
    # zona segura para maskable
    if maskable:
        c.translate(256, 256); c.scale(0.78, 0.78); c.translate(-256, -256)
    # rejilla sutil
    c.set_source_rgba(1, 1, 1, 0.07); c.set_line_width(3)
    for i in range(96, 450, 64):
        c.move_to(i, 70); c.line_to(i, 442); c.move_to(70, i); c.line_to(442, i)
    c.stroke()
    # arco y líneas de dibujo
    c.set_line_cap(cairo.LINE_CAP_ROUND); c.set_line_join(cairo.LINE_JOIN_ROUND)
    c.set_source_rgb(0.18, 0.55, 1.0); c.set_line_width(26)
    c.move_to(110, 392); c.line_to(392, 392); c.line_to(392, 120); c.stroke()
    c.set_source_rgb(1, 0.84, 0.29); c.set_line_width(22)
    c.arc(392, 392, 250, math.pi, 1.5*math.pi); c.stroke()
    # pinzamientos
    c.set_source_rgb(1, 1, 1)
    for (x, y) in [(110, 392), (392, 392), (392, 120), (142, 392), (392, 142)][:3]:
        c.rectangle(x-20, y-20, 40, 40); c.fill()
    # texto
    c.select_font_face('DejaVu Sans', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    c.set_font_size(104)
    ext = c.text_extents('DWG')
    c.move_to(232 - ext[2]/2 - ext[0], 312)
    c.set_source_rgb(1, 1, 1); c.show_text('DWG')
    s.write_to_png(path)
for sz in (192, 512):
    draw(sz, False, f'icons/icon-{sz}.png')
    draw(sz, True, f'icons/maskable-{sz}.png')
print('ok')
