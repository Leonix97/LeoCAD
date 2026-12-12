// Renderizado en canvas 2D por lotes (Path2D agrupados por color/tipo de línea)
import { ACI } from './aci.js';
import { insertMatrix, mMul, evalSpline, IDM } from './model.js';
import { plinePts, ellipsePts, textLayout, mleaderTextLayout, hatchSegments, docExtents } from './geom.js';

const FONT = 'Roboto, "Segoe UI", Arial, sans-serif';
const CAP = 0.716; // altura de mayúsculas / em

const hex = (n) => '#' + (n & 0xffffff).toString(16).padStart(6, '0');

function boxTexts(texts, from) {
  // cajas de texto para descartar fuera de vista
  for (let i = from; i < texts.length; i++) {
    const t = texts[i];
    const n = t.lines.length, lh = t.h * 1.667 * (t.ls || 1);
    const w = (t.natW || t.h * 4) * (t.wf || 1), hh = t.h + (n - 1) * lh;
    const r = Math.hypot(w, hh) + t.h;
    t.bb = [t.x - r, t.y - r, t.x + r, t.y + r];
  }
}

const PC = new WeakMap(); // entidad -> {ox, oy, s, f, ff, pts, texts}
const BPC = new WeakMap(); // bloque -> partes

export class Renderer {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.mctx = document.createElement('canvas').getContext('2d');
    this.mctx.font = '100px ' + FONT;
    this.s = 1; this.rcx = 0; this.rcy = 0;
    this.O = { x: 0, y: 0 };
    this.dark = true;
    this.batches = []; this.texts = []; this.points = []; this.xlines = [];
    this.doc = null;
    this.lastMs = 0;
    this.snapshot = null;
    this.resize();
  }

  get W() { return this.cv.clientWidth; }
  get H() { return this.cv.clientHeight; }

  resize() {
    const d = Math.min(window.devicePixelRatio || 1, 3);
    this.dpr = d;
    const w = Math.max(1, Math.round(this.cv.clientWidth * d)), h = Math.max(1, Math.round(this.cv.clientHeight * d));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
  }

  // coordenadas: mundo <-> pantalla (css px)
  w2s(x, y) { return [(x - this.O.x - this.rcx) * this.s + this.W / 2, this.H / 2 - (y - this.O.y - this.rcy) * this.s]; }
  s2w(px, py) { return [(px - this.W / 2) / this.s + this.rcx + this.O.x, (this.H / 2 - py) / this.s + this.rcy + this.O.y]; }

  setDoc(doc, keepView = false) {
    this.doc = doc;
    if (!keepView) {
      const ex = docExtents(doc);
      if (ex) this.O = { x: (ex[0] + ex[2]) / 2, y: (ex[1] + ex[3]) / 2 };
      else this.O = { x: 0, y: 0 };
    }
    this.rebuild();
    if (!keepView) this.zoomExtents();
  }

  zoomExtents() {
    const ex = this.doc && docExtents(this.doc);
    if (!ex) { this.s = Math.min(this.W, this.H) / 20; this.rcx = -this.O.x; this.rcy = -this.O.y; if (!this.doc?.ents.length) { this.rcx = 10 - this.O.x; this.rcy = 10 - this.O.y; } return; }
    this.zoomBox(ex[0], ex[1], ex[2], ex[3]);
  }

  zoomBox(x0, y0, x1, y1) {
    const w = Math.max(x1 - x0, 1e-6), h = Math.max(y1 - y0, 1e-6);
    this.s = Math.min(this.W / w, this.H / h) * 0.9;
    if (!isFinite(this.s) || this.s <= 0) this.s = 1;
    this.rcx = (x0 + x1) / 2 - this.O.x; this.rcy = (y0 + y1) / 2 - this.O.y;
  }

  zoomAt(px, py, f) {
    const [wx, wy] = this.s2w(px, py);
    this.s = Math.max(1e-9, Math.min(1e9, this.s * f));
    const [wx2, wy2] = this.s2w(px, py);
    this.rcx += wx - wx2; this.rcy += wy - wy2;
  }

  pan(dx, dy) { this.rcx -= dx / this.s; this.rcy += dy / this.s; }

  // ---------- estilos ----------
  aciCss(c) { if (c === 7) return this.dark ? '#ffffff' : '#000000'; return hex(ACI[c] ?? 0xffffff); }
  layerCss(name) {
    const L = this.doc.layers[name];
    if (!L) return this.aciCss(7);
    if (L.rgb != null) { if ((L.rgb === 0xffffff && !this.dark) || (L.rgb === 0 && this.dark)) return this.aciCss(7); return hex(L.rgb); }
    return this.aciCss(L.aci);
  }
  entCss(c, rgb, layerName, byBlockCss) {
    if (rgb != null) { if ((rgb === 0xffffff && !this.dark) || (rgb === 0 && this.dark)) return this.aciCss(7); return hex(rgb); }
    if (c === 256 || c == null) return this.layerCss(layerName);
    if (c === 0) return byBlockCss || this.aciCss(7);
    return this.aciCss(c);
  }
  dashFor(lt, lts) {
    const lt2 = (lt || 'CONTINUOUS').toUpperCase();
    if (lt2 === 'CONTINUOUS' || lt2 === 'BYBLOCK' || lt2 === 'BYLAYER') return null;
    const d = this.doc.ltypes[lt2];
    if (!d || !d.pat || !d.pat.length) return null;
    const sc = (this.doc.ltscale || 1) * (lts || 1);
    const L = d.pat.reduce((s, v) => s + Math.abs(v), 0) * sc;
    if (L <= 0) return null;
    const out = [];
    for (const v of d.pat) {
      const isDash = v >= 0;
      const len = v === 0 ? L * 0.01 : Math.abs(v) * sc;
      const wantDash = out.length % 2 === 0;
      if (isDash === wantDash) out.push(len);
      else if (out.length) out[out.length - 1] += len;
      else out.push(0, len);
    }
    if (out.length % 2) out.push(0);
    return { arr: out, L };
  }

  // ---------- caminos por entidad (coordenadas desplazadas ox,oy) ----------
  entPaths(e, ox, oy) {
    let c = PC.get(e);
    if (c && c.ox === ox && c.oy === oy) return c;
    c = { ox, oy, s: null, f: null, ff: null, pts: null, texts: null, xl: null };
    const S = () => (c.s || (c.s = new Path2D()));
    const F = () => (c.f || (c.f = new Path2D()));
    const polyTo = (p, pts, close) => {
      if (!pts.length) return;
      p.moveTo(pts[0][0] - ox, pts[0][1] - oy);
      for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0] - ox, pts[i][1] - oy);
      if (close) p.closePath();
    };
    const arrow = (p0, p1, sz) => {
      const dx = p1[0] - p0[0], dy = p1[1] - p0[1], l = Math.hypot(dx, dy);
      if (l < 1e-12 || !(sz > 0)) return;
      const ux = dx / l, uy = dy / l, w = sz / 6;
      const f = F();
      f.moveTo(p0[0] - ox, p0[1] - oy);
      f.lineTo(p0[0] + ux * sz - uy * w - ox, p0[1] + uy * sz + ux * w - oy);
      f.lineTo(p0[0] + ux * sz + uy * w - ox, p0[1] + uy * sz - ux * w - oy);
      f.closePath();
    };
    switch (e.t) {
      case 'LINE': { const p = S(); p.moveTo(e.x1 - ox, e.y1 - oy); p.lineTo(e.x2 - ox, e.y2 - oy); break; }
      case 'CIRCLE': { const p = S(); p.moveTo(e.x + e.r - ox, e.y - oy); p.arc(e.x - ox, e.y - oy, e.r, 0, Math.PI * 2); break; }
      case 'ARC': {
        const p = S();
        p.moveTo(e.x + e.r * Math.cos(e.a1) - ox, e.y + e.r * Math.sin(e.a1) - oy);
        let a2 = e.a2; while (a2 <= e.a1) a2 += Math.PI * 2;
        p.arc(e.x - ox, e.y - oy, e.r, e.a1, a2, false);
        break;
      }
      case 'ELLIPSE': polyTo(S(), ellipsePts(e), false); break;
      case 'PLINE': {
        const v = e.v, n = v.length;
        if (!n) break;
        const p = S();
        p.moveTo(v[0][0] - ox, v[0][1] - oy);
        const segs = e.closed ? n : n - 1;
        for (let i = 0; i < segs; i++) {
          const a = v[i], b = v[(i + 1) % n];
          if (a[2] && Math.abs(a[2]) > 1e-9) {
            const th = 4 * Math.atan(a[2]);
            const dx = b[0] - a[0], dy = b[1] - a[1], cl = Math.hypot(dx, dy);
            if (cl > 1e-12) {
              const d = (cl / 2) * (1 - a[2] * a[2]) / (2 * a[2]);
              const cx = (a[0] + b[0]) / 2 - dy / cl * d, cy = (a[1] + b[1]) / 2 + dx / cl * d;
              const r = Math.hypot(a[0] - cx, a[1] - cy);
              const s1 = Math.atan2(a[1] - cy, a[0] - cx), s2 = Math.atan2(b[1] - cy, b[0] - cx);
              p.arc(cx - ox, cy - oy, r, s1, s2, th < 0);
              continue;
            }
          }
          p.lineTo(b[0] - ox, b[1] - oy);
        }
        if (e.closed) p.closePath();
        if (e.w && e.w > 0) { // polilínea con grosor: contorno relleno por segmentos
          const pts = plinePts(e), f = F(), hw = e.w / 2;
          for (let i = 0; i < pts.length - 1; i++) {
            const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
            if (l < 1e-12) continue;
            const nx = -dy / l * hw, ny = dx / l * hw;
            f.moveTo(a[0] + nx - ox, a[1] + ny - oy); f.lineTo(b[0] + nx - ox, b[1] + ny - oy);
            f.lineTo(b[0] - nx - ox, b[1] - ny - oy); f.lineTo(a[0] - nx - ox, a[1] - ny - oy); f.closePath();
          }
          c.wide = true;
        }
        break;
      }
      case 'SPLINE': polyTo(S(), evalSpline(e), false); break;
      case 'POINT': c.pts = [[e.x - ox, e.y - oy]]; break;
      case 'SOLID': polyTo(F(), e.p, true); break;
      case 'HATCH': {
        const fill = new Path2D();
        for (const l of e.loops) polyTo(fill, plinePts({ v: l, closed: true }), true);
        if (e.solid) c.f = fill;
        else {
          const segs = hatchSegments(e);
          if (segs) {
            const p = S();
            for (let i = 0; i < segs.length; i += 4) { p.moveTo(segs[i] - ox, segs[i + 1] - oy); p.lineTo(segs[i + 2] - ox, segs[i + 3] - oy); }
            if (!segs.length) c.ff = fill;
          } else c.ff = fill;
        }
        break;
      }
      case 'LEADER':
        polyTo(S(), e.pts, false);
        if (e.arrow) arrow(e.pts[0], e.pts[1], e.asz);
        break;
      case 'MLEADER':
        for (const l of e.lines) { polyTo(S(), l, false); if (l.length >= 2) arrow(l[0], l[1], e.asz); }
        for (const l of e.dogs || []) polyTo(S(), l, false);
        if (e.s) c.texts = [this.layoutRS(mleaderTextLayout(e), ox, oy)];
        break;
      case 'TEXT': case 'MTEXT': case 'ATTDEF': case 'ATTRIB': {
        const L = textLayout(e);
        if (e.t === 'ATTDEF') L.lines = [e.tag || e.s || ''];
        c.texts = [this.layoutRS(L, ox, oy)];
        break;
      }
      case 'XLINE': case 'RAY': c.xl = [e.x - ox, e.y - oy, e.dx, e.dy, e.t === 'RAY']; break;
    }
    PC.set(e, c);
    return c;
  }

  // layout de texto en espacio desplazado + envoltura de MTEXT medida
  layoutRS(L, ox, oy) {
    const o = { ...L, x: L.x - ox, y: L.y - oy };
    const m = this.mctx;
    const em = L.h / CAP; // em del mundo
    if (L.multi && L.w > 0) {
      const maxPx = (L.w / em) * 100 * 1.02;
      const out = [];
      for (const para of L.lines) {
        const words = para.split(/(\s+)/);
        let cur = '';
        for (const w of words) {
          const t = cur + w;
          if (cur && m.measureText(t).width > maxPx && w.trim()) { out.push(cur.trimEnd()); cur = w.trimStart(); }
          else cur = t;
        }
        out.push(cur);
      }
      o.lines = out;
    }
    let wmax = 0;
    for (const s of o.lines) wmax = Math.max(wmax, m.measureText(s).width);
    o.natW = (wmax / 100) * em; // ancho natural (wf=1)
    if (L.fitW && o.natW > 0) o.wf = L.fitW / o.natW;
    return o;
  }

  // ---------- partes de bloque (relativas al centro del bloque) ----------
  blockParts(blk) {
    let P = BPC.get(blk);
    if (P) return P;
    P = { groups: new Map(), texts: [], inserts: [], pts: [], cx: 0, cy: 0 };
    BPC.set(blk, P);
    // centro aproximado para precisión numérica
    let n = 0, sx = 0, sy = 0;
    for (const e of blk.ents) {
      const x = e.x ?? e.x1 ?? (e.v && e.v[0] && e.v[0][0]) ?? (e.loops && e.loops[0] && e.loops[0][0] && e.loops[0][0][0]);
      const y = e.y ?? e.y1 ?? (e.v && e.v[0] && e.v[0][1]) ?? (e.loops && e.loops[0] && e.loops[0][0] && e.loops[0][0][1]);
      if (typeof x === 'number' && typeof y === 'number' && isFinite(x) && isFinite(y)) { sx += x; sy += y; n++; }
    }
    if (n) { P.cx = sx / n; P.cy = sy / n; }
    for (const e of blk.ents) {
      if (e.hidden || e.t === 'ATTDEF') continue;
      if (e.t === 'INSERT') { P.inserts.push(e); continue; }
      const c = this.entPaths(e, P.cx, P.cy);
      const key = `${e.ly}|${e.c}|${e.rgb ?? ''}|${e.lt}|${e.lts || 1}`;
      let g = P.groups.get(key);
      if (!g) { g = { ly: e.ly, c: e.c, rgb: e.rgb ?? null, lt: e.lt, lts: e.lts || 1, s: null, f: null, ff: null }; P.groups.set(key, g); }
      if (c.s) (g.s || (g.s = new Path2D())).addPath(c.s);
      if (c.f) (g.f || (g.f = new Path2D())).addPath(c.f);
      if (c.ff) (g.ff || (g.ff = new Path2D())).addPath(c.ff);
      if (c.texts) for (const t of c.texts) P.texts.push({ L: t, ly: e.ly, c: e.c, rgb: e.rgb ?? null });
      if (c.pts) for (const p of c.pts) P.pts.push({ p, ly: e.ly, c: e.c, rgb: e.rgb ?? null });
    }
    return P;
  }

  // ---------- construir lotes ----------
  rebuild() {
    const t0 = performance.now();
    const doc = this.doc;
    if (!doc) return;
    const B = new Map();
    const getB = (css, lt, lts) => {
      const key = css + '|' + (lt || '') + '|' + (lts || 1);
      let b = B.get(key);
      if (!b) { b = { css, dash: this.dashFor(lt, lts), s: null, f: null, ff: null }; B.set(key, b); }
      return b;
    };
    const texts = [], points = [], xl = [];
    const ox = this.O.x, oy = this.O.y;
    const vis = (L) => L && L.on && !L.frozen;
    const self = this;

    function trLayout(L, M, css) {
      const k1 = Math.hypot(M.a, M.b), k2 = Math.hypot(M.c, M.d) || k1;
      const o = { ...L, css };
      o.x = M.a * L.x + M.c * L.y + M.e; o.y = M.b * L.x + M.d * L.y + M.f;
      o.rot = (L.rot || 0) + Math.atan2(M.b, M.a);
      o.h = L.h * k2; o.wf = (L.wf || 1) * (k1 / k2); o.natW = (L.natW || 0) * k1;
      if (o.w) o.w *= k1;
      return o;
    }

    function emitInsert(ins, Mp, inh, depth) {
      if (depth > 12) return;
      const blk = doc.blocks[ins.name];
      if (!blk) return;
      const effL = ins.ly === '0' && inh ? inh.ly : ins.ly;
      const LI = doc.layers[effL];
      if (LI && LI.frozen) return;
      const insCss = self.entCss(ins.c, ins.rgb, effL, inh && inh.css);
      let insLt = ins.lt === '' ? (LI ? LI.lt : '') : ins.lt;
      if (insLt === 'BYBLOCK') insLt = inh ? inh.lt : '';
      const P = self.blockParts(blk);
      const inh2 = { ly: effL, css: insCss, lt: insLt };
      for (let r = 0; r < (ins.rows || 1); r++) for (let cc = 0; cc < (ins.cols || 1); cc++) {
        const Mc = mMul(Mp, insertMatrix(ins, blk, cc, r));
        const Mi = mMul(Mc, { a: 1, b: 0, c: 0, d: 1, e: P.cx, f: P.cy });
        const dm = new DOMMatrix([Mi.a, Mi.b, Mi.c, Mi.d, Mi.e, Mi.f]);
        for (const g of P.groups.values()) {
          const gl = g.ly === '0' ? effL : g.ly;
          const Lg = doc.layers[gl];
          if (!vis(Lg)) continue;
          const css = self.entCss(g.c, g.rgb, gl, insCss);
          let lt = g.lt === '' ? Lg.lt : g.lt;
          if (lt === 'BYBLOCK') lt = insLt;
          const b = getB(css, lt, g.lts);
          if (g.s) (b.s || (b.s = new Path2D())).addPath(g.s, dm);
          if (g.f) (b.f || (b.f = new Path2D())).addPath(g.f, dm);
          if (g.ff) (b.ff || (b.ff = new Path2D())).addPath(g.ff, dm);
        }
        for (const t of P.texts) {
          const gl = t.ly === '0' ? effL : t.ly;
          if (!vis(doc.layers[gl])) continue;
          texts.push(trLayout(t.L, Mi, self.entCss(t.c, t.rgb, gl, insCss)));
        }
        for (const q of P.pts) {
          const gl = q.ly === '0' ? effL : q.ly;
          if (!vis(doc.layers[gl])) continue;
          points.push([Mi.a * q.p[0] + Mi.c * q.p[1] + Mi.e, Mi.b * q.p[0] + Mi.d * q.p[1] + Mi.f, self.entCss(q.c, q.rgb, gl, insCss)]);
        }
        for (const ch of P.inserts) emitInsert(ch, Mc, inh2, depth + 1);
      }
      for (const a of ins.att || []) {
        if (a.inv || a.hidden) continue;
        const gl = a.ly === '0' ? effL : a.ly;
        if (!vis(doc.layers[gl])) continue;
        const c = self.entPaths(a, 0, 0);
        for (const t of c.texts || []) texts.push(trLayout(t, Mp, self.entCss(a.c, a.rgb, gl, insCss)));
      }
    }

    const ROOT = { a: 1, b: 0, c: 0, d: 1, e: -ox, f: -oy };
    const emitTop = (e) => {
      if (e.hidden) return;
      if (e.t === 'INSERT') { emitInsert(e, ROOT, null, 0); return; }
      const L = doc.layers[e.ly];
      if (!vis(L)) return;
      const c = this.entPaths(e, ox, oy);
      const css = this.entCss(e.c, e.rgb, e.ly, null);
      const lt = e.lt === '' ? L.lt : e.lt;
      if (c.s || c.f || c.ff) {
        const b = getB(css, lt, e.lts);
        if (c.s) (b.s || (b.s = new Path2D())).addPath(c.s);
        if (c.f) (b.f || (b.f = new Path2D())).addPath(c.f);
        if (c.ff) (b.ff || (b.ff = new Path2D())).addPath(c.ff);
      }
      if (c.texts) for (const t of c.texts) texts.push({ ...t, css });
      if (c.pts) for (const p of c.pts) points.push([p[0], p[1], css]);
      if (c.xl) xl.push([...c.xl, css]);
    };
    for (const e of doc.ents) emitTop(e);
    // para agregar objetos nuevos sin reconstruir todo
    this._append = (list) => {
      const t0 = texts.length;
      for (const e of list) emitTop(e);
      boxTexts(texts, t0);
      this.batches = [...B.values()];
    };
    boxTexts(texts, 0);
    this.batches = [...B.values()];
    this.texts = texts; this.points = points; this.xlines = xl;
    this.buildMs = performance.now() - t0;
  }

  appendEnts(list) {
    if (!this._append) { this.rebuild(); return; }
    const t0 = performance.now();
    this._append(list);
    this.buildMs = performance.now() - t0;
  }

  // ---------- dibujo ----------
  setWorldTransform(ctx) {
    const d = this.dpr, s = this.s;
    ctx.setTransform(d * s, 0, 0, -d * s, d * (this.W / 2 - this.rcx * s), d * (this.H / 2 + this.rcy * s));
  }

  draw(overlay) {
    const t0 = performance.now();
    const ctx = this.ctx, d = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.dark ? '#1d232b' : '#ffffff';
    ctx.fillRect(0, 0, this.cv.width, this.cv.height);
    if (this.doc) {
      this.setWorldTransform(ctx);
      const lw = 1 / this.s;
      ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
      for (const b of this.batches) {
        if (b.f) { ctx.fillStyle = b.css; ctx.fill(b.f, 'evenodd'); }
        if (b.ff) { ctx.globalAlpha = 0.22; ctx.fillStyle = b.css; ctx.fill(b.ff, 'evenodd'); ctx.globalAlpha = 1; }
      }
      for (const b of this.batches) {
        if (!b.s) continue;
        ctx.strokeStyle = b.css; ctx.lineWidth = lw;
        if (b.dash && b.dash.L * this.s > 4) ctx.setLineDash(b.dash.arr); else ctx.setLineDash([]);
        ctx.stroke(b.s);
      }
      ctx.setLineDash([]);
      ctx.setTransform(d, 0, 0, d, 0, 0);
      // líneas infinitas
      for (const x of this.xlines) {
        const [sx, sy] = this.rs2s(x[0], x[1]);
        const L = (this.W + this.H) * 4;
        ctx.strokeStyle = x[5]; ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x[4] ? sx : sx - x[2] * L, x[4] ? sy : sy + x[3] * L);
        ctx.lineTo(sx + x[2] * L, sy - x[3] * L);
        ctx.stroke();
      }
      // puntos
      for (const p of this.points) {
        const [sx, sy] = this.rs2s(p[0], p[1]);
        if (sx < -4 || sy < -4 || sx > this.W + 4 || sy > this.H + 4) continue;
        ctx.fillStyle = p[2]; ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
      }
      this.drawTexts(ctx);
    }
    if (overlay) { ctx.setTransform(d, 0, 0, d, 0, 0); overlay(ctx); }
    this.lastMs = performance.now() - t0;
  }

  rs2s(x, y) { return [(x - this.rcx) * this.s + this.W / 2, this.H / 2 - (y - this.rcy) * this.s]; }

  drawTexts(ctx) {
    const s = this.s, W = this.W, H = this.H;
    const vx0 = this.rcx - W / 2 / s, vx1 = this.rcx + W / 2 / s, vy0 = this.rcy - H / 2 / s, vy1 = this.rcy + H / 2 / s;
    let drawn = 0;
    for (const t of this.texts) {
      const hp = t.h * s;
      if (hp < 1.6) continue;
      const bb = t.bb;
      if (bb[2] < vx0 || bb[0] > vx1 || bb[3] < vy0 || bb[1] > vy1) continue;
      const [sx, sy] = this.rs2s(t.x, t.y);
      if (hp < 3.5) { // texto diminuto: una raya gris
        const w = (t.natW || t.h * 3) * (t.wf || 1) * s;
        ctx.save(); ctx.translate(sx, sy); ctx.rotate(-(t.rot || 0));
        ctx.globalAlpha = 0.5; ctx.fillStyle = t.css; ctx.fillRect(-t.ax * w, -hp, w, hp * 0.8); ctx.restore();
        continue;
      }
      const fpx = hp / CAP;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(-(t.rot || 0));
      if (t.wf && Math.abs(t.wf - 1) > 1e-3) ctx.scale(t.wf, 1);
      ctx.font = fpx.toFixed(2) + 'px ' + FONT;
      ctx.fillStyle = t.css;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = t.ax === 0.5 ? 'center' : t.ax === 1 ? 'right' : 'left';
      const n = t.lines.length, lh = hp * 1.667 * (t.ls || 1);
      const tot = hp + (n - 1) * lh;
      let y0; // línea base de la primera línea (pantalla, hacia abajo +)
      if (t.va === 'top') y0 = hp;
      else if (t.va === 'middle') y0 = -tot / 2 + hp;
      else if (t.va === 'bottom') y0 = -(n - 1) * lh - fpx * 0.21;
      else y0 = -(n - 1) * lh;
      for (let i = 0; i < n; i++) if (t.lines[i]) ctx.fillText(t.lines[i], 0, y0 + i * lh);
      ctx.restore();
      if (++drawn > 6000) break;
    }
  }

  // ---------- resaltado de selección ----------
  selectionPath(ents) {
    const doc = this.doc, ox = this.O.x, oy = this.O.y;
    const out = new Path2D(), fills = new Path2D(), boxes = [];
    const self = this;
    function addIns(ins, Mp, depth) {
      const blk = doc.blocks[ins.name];
      if (!blk || depth > 8) return;
      const P = self.blockParts(blk);
      for (let r = 0; r < (ins.rows || 1); r++) for (let cc = 0; cc < (ins.cols || 1); cc++) {
        const Mc = mMul(Mp, insertMatrix(ins, blk, cc, r));
        const Mi = mMul(Mc, { a: 1, b: 0, c: 0, d: 1, e: P.cx, f: P.cy });
        const dm = new DOMMatrix([Mi.a, Mi.b, Mi.c, Mi.d, Mi.e, Mi.f]);
        for (const g of P.groups.values()) { if (g.s) out.addPath(g.s, dm); if (g.f) fills.addPath(g.f, dm); if (g.ff) fills.addPath(g.ff, dm); }
        for (const ch of P.inserts) addIns(ch, Mc, depth + 1);
      }
    }
    const ROOT = { a: 1, b: 0, c: 0, d: 1, e: -ox, f: -oy };
    for (const e of ents) {
      if (e.t === 'INSERT') { addIns(e, ROOT, 0); for (const a of e.att || []) { const c = this.entPaths(a, 0, 0); if (c.texts) boxes.push({ ...c.texts[0], x: c.texts[0].x - ox, y: c.texts[0].y - oy }); } continue; }
      const c = this.entPaths(e, ox, oy);
      if (c.s) out.addPath(c.s);
      if (c.f) fills.addPath(c.f);
      if (c.ff) fills.addPath(c.ff);
      if (c.texts) for (const t of c.texts) boxes.push(t);
      if (c.pts) for (const p of c.pts) { out.moveTo(p[0] - 2 / this.s, p[1]); out.arc(p[0], p[1], 2 / this.s, 0, Math.PI * 2); }
    }
    return { out, fills, boxes };
  }

  drawSelection(ctx, sel, color = '#4da3ff') {
    if (!sel.length) return;
    const { out, fills, boxes } = this.selectionPath(sel);
    const d = this.dpr;
    this.setWorldTransform(ctx);
    ctx.globalAlpha = 0.35; ctx.fillStyle = color; ctx.fill(fills, 'evenodd'); ctx.globalAlpha = 1;
    ctx.strokeStyle = color; ctx.lineWidth = 3 / this.s; ctx.setLineDash([]);
    ctx.stroke(out);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([5, 3]);
    for (const t of boxes) {
      const [sx, sy] = this.rs2s(t.x, t.y);
      const hp = t.h * this.s, n = t.lines.length, lh = hp * 1.667 * (t.ls || 1);
      const w = (t.natW || t.h * 3) * (t.wf || 1) * this.s;
      const tot = hp + (n - 1) * lh;
      let top = t.va === 'top' ? 0 : t.va === 'middle' ? -tot / 2 : t.va === 'bottom' ? -tot : -hp - (n - 1) * lh;
      ctx.save(); ctx.translate(sx, sy); ctx.rotate(-(t.rot || 0));
      ctx.strokeRect(-t.ax * w - 2, top - 2, w + 4, tot + 4 + hp * 0.25);
      ctx.restore();
    }
    ctx.setLineDash([]);
  }
}
