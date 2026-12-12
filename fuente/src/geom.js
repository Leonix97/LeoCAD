// Geometría en coordenadas del mundo (doble precisión): bbox, selección, snaps, rayado
import { evalSpline, bulgePts, arcPts, insertMatrix, mMul, mApply, IDM } from './model.js';

const GC = new WeakMap(); // entidad -> {polys, bb, snaps}
const BC = new WeakMap(); // bloque -> {polys, bb, snaps}

export function clearBlockCache() { /* WeakMap: se limpia sola */ }

function bbOf(polys) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const p of polys) for (let i = 0; i < p.length; i += 2) {
    const x = p[i], y = p[i + 1];
    if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y;
  }
  return a === Infinity ? null : [a, b, c, d];
}
const flat = (pts) => { const o = new Array(pts.length * 2); for (let i = 0; i < pts.length; i++) { o[2 * i] = pts[i][0]; o[2 * i + 1] = pts[i][1]; } return o; };

export function plinePts(e) {
  const v = e.v, n = v.length, out = [];
  if (!n) return out;
  const segs = e.closed ? n : n - 1;
  out.push([v[0][0], v[0][1]]);
  for (let i = 0; i < segs; i++) {
    const p = v[i], q = v[(i + 1) % n];
    const pts = bulgePts(p[0], p[1], q[0], q[1], p[2]);
    for (let k = 1; k < pts.length; k++) out.push(pts[k]);
  }
  return out;
}

export function ellipsePts(e) {
  const R = Math.hypot(e.mx, e.my), rot = Math.atan2(e.my, e.mx), r2 = R * e.ratio;
  let a1 = e.a1, a2 = e.a2;
  let sw = a2 - a1; while (sw <= 0) sw += Math.PI * 2;
  const n = Math.max(16, Math.ceil(sw / (Math.PI / 32)));
  const co = Math.cos(rot), si = Math.sin(rot), out = [];
  for (let i = 0; i <= n; i++) {
    const t = a1 + sw * i / n, x = R * Math.cos(t), y = r2 * Math.sin(t);
    out.push([e.x + x * co - y * si, e.y + x * si + y * co]);
  }
  return out;
}

// --- texto: ancla y caja aproximada ---
export const CHAR_W = 0.62; // ancho medio de carácter / altura
export function textLayout(e) {
  // devuelve {x,y,rot,h,wf,ax(0..1),va('base'|'bottom'|'middle'|'top'),lines,fitW}
  if (e.t === 'MTEXT') {
    const col = (e.att - 1) % 3, row = Math.floor((e.att - 1) / 3);
    return { x: e.x, y: e.y, rot: e.rot || 0, h: e.h, wf: 1, ax: col / 2, va: ['top', 'middle', 'bottom'][row] || 'top', lines: (e.s || '').split('\n'), w: e.w || 0, ls: e.ls || 1, multi: true };
  }
  let x = e.x, y = e.y, rot = e.rot || 0, ax = 0, va = 'base', fitW = 0;
  const ha = e.ha | 0, vaa = e.va | 0;
  if (ha === 3 || ha === 5) {
    const dx = e.x2 - e.x, dy = e.y2 - e.y;
    if (Math.hypot(dx, dy) > 1e-9) { rot = Math.atan2(dy, dx); fitW = Math.hypot(dx, dy); }
  } else if (ha !== 0 || vaa !== 0) {
    x = e.x2; y = e.y2;
    ax = ha === 1 || ha === 4 ? 0.5 : ha === 2 ? 1 : 0;
    va = ha === 4 ? 'middle' : ['base', 'bottom', 'middle', 'top'][vaa] || 'base';
  }
  return { x, y, rot, h: e.h, wf: e.wf || 1, ax, va, lines: [e.s || ''], fitW, ls: 1 };
}

export function textBox(L) {
  // caja (4 esquinas) en el mundo, estimada
  const n = L.lines.length;
  let wmax = 0;
  for (const s of L.lines) wmax = Math.max(wmax, s.length);
  let w = L.fitW || wmax * CHAR_W * L.h * L.wf;
  if (L.multi && L.w > 0) w = Math.min(w, L.w) || L.w;
  if (L.multi && L.w > 0 && wmax * CHAR_W * L.h > L.w) w = L.w;
  const lh = L.h * 1.667 * (L.ls || 1);
  const tot = L.h + (n - 1) * lh;
  let top;
  if (L.va === 'top') top = 0; else if (L.va === 'middle') top = tot / 2; else if (L.va === 'bottom') top = tot; else top = L.h + (n - 1) * lh;
  // en ejes locales (x a la derecha, y arriba) origen en ancla
  const x0 = -L.ax * w, x1 = x0 + w;
  const y1 = top, y0 = top - tot - (L.va === 'base' && n === 1 ? L.h * 0.25 : 0);
  const co = Math.cos(L.rot), si = Math.sin(L.rot);
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([u, v]) => [L.x + u * co - v * si, L.y + u * si + v * co]);
}

// --- geometría por entidad (sin INSERT) ---
function rawGeom(e, doc) {
  const polys = [], snaps = [];
  const S = (x, y, k) => snaps.push([x, y, k]);
  const addPts = (pts, closed) => { if (pts.length) polys.push(flat(closed ? [...pts, pts[0]] : pts)); };
  switch (e.t) {
    case 'LINE':
      polys.push([e.x1, e.y1, e.x2, e.y2]);
      S(e.x1, e.y1, 'end'); S(e.x2, e.y2, 'end'); S((e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2, 'mid');
      break;
    case 'CIRCLE':
      addPts(arcPts(e.x, e.y, e.r, 0, Math.PI * 2, true, 72), false);
      S(e.x, e.y, 'cen');
      for (let i = 0; i < 4; i++) S(e.x + e.r * Math.cos(i * Math.PI / 2), e.y + e.r * Math.sin(i * Math.PI / 2), 'qua');
      break;
    case 'ARC': {
      const pts = arcPts(e.x, e.y, e.r, e.a1, e.a2, true);
      addPts(pts, false);
      S(e.x, e.y, 'cen'); S(pts[0][0], pts[0][1], 'end'); S(pts[pts.length - 1][0], pts[pts.length - 1][1], 'end');
      let sw = e.a2 - e.a1; while (sw <= 0) sw += Math.PI * 2;
      const am = e.a1 + sw / 2; S(e.x + e.r * Math.cos(am), e.y + e.r * Math.sin(am), 'mid');
      break;
    }
    case 'ELLIPSE': {
      const pts = ellipsePts(e); addPts(pts, false); S(e.x, e.y, 'cen');
      if (Math.abs(e.a2 - e.a1 - Math.PI * 2) > 1e-6) { S(pts[0][0], pts[0][1], 'end'); S(pts[pts.length - 1][0], pts[pts.length - 1][1], 'end'); }
      break;
    }
    case 'PLINE': {
      const pts = plinePts(e);
      addPts(pts, false);
      const v = e.v, n = v.length;
      for (const p of v) S(p[0], p[1], 'end');
      const segs = e.closed ? n : n - 1;
      for (let i = 0; i < segs; i++) {
        const p = v[i], q = v[(i + 1) % n];
        if (!p[2]) S((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 'mid');
        else { const m = bulgePts(p[0], p[1], q[0], q[1], p[2]); const mm = m[Math.floor(m.length / 2)]; S(mm[0], mm[1], 'mid'); }
      }
      break;
    }
    case 'SPLINE': {
      const pts = evalSpline(e); addPts(pts, false);
      if (pts.length) { S(pts[0][0], pts[0][1], 'end'); S(pts[pts.length - 1][0], pts[pts.length - 1][1], 'end'); }
      break;
    }
    case 'POINT': polys.push([e.x, e.y, e.x, e.y]); S(e.x, e.y, 'nod'); break;
    case 'TEXT': case 'MTEXT': case 'ATTDEF': case 'ATTRIB': {
      const box = textBox(textLayout(e));
      addPts(box, true);
      S(e.x, e.y, 'ins');
      break;
    }
    case 'HATCH':
      for (const l of e.loops) {
        const pts = plinePts({ v: l, closed: true });
        addPts(pts, false);
        for (const p of l) S(p[0], p[1], 'end');
      }
      break;
    case 'SOLID': addPts(e.p, true); for (const p of e.p) S(p[0], p[1], 'end'); break;
    case 'LEADER': addPts(e.pts, false); for (const p of e.pts) S(p[0], p[1], 'end'); break;
    case 'MLEADER':
      for (const l of [...e.lines, ...(e.dogs || [])]) { addPts(l, false); for (const p of l) S(p[0], p[1], 'end'); }
      if (e.s) addPts(textBox(mleaderTextLayout(e)), true);
      break;
    case 'XLINE': case 'RAY':
      polys.push([e.x, e.y, e.x + e.dx, e.y + e.dy]); S(e.x, e.y, 'end');
      break;
  }
  return { polys, snaps, bb: bbOf(polys) };
}

export function mleaderTextLayout(e) {
  return textLayout({ t: 'MTEXT', x: e.tx, y: e.ty, h: e.th, w: e.tw, rot: e.trot || 0, att: e.tatt || 1, s: e.s, ls: 1 });
}

function tPolys(polys, M) {
  return polys.map((p) => {
    const o = new Array(p.length);
    for (let i = 0; i < p.length; i += 2) { o[i] = M.a * p[i] + M.c * p[i + 1] + M.e; o[i + 1] = M.b * p[i] + M.d * p[i + 1] + M.f; }
    return o;
  });
}

export function blockGeom(blk, doc, depth = 0) {
  let g = BC.get(blk);
  if (g) return g;
  const polys = [], snaps = [];
  if (depth < 10) {
    for (const e of blk.ents) {
      if (e.t === 'ATTDEF') continue;
      const ge = entGeom(e, doc, depth + 1);
      for (const p of ge.polys) polys.push(p);
      for (const s of ge.snaps) snaps.push(s);
    }
  }
  g = { polys, snaps, bb: bbOf(polys) };
  BC.set(blk, g);
  return g;
}

export function entGeom(e, doc, depth = 0) {
  let g = GC.get(e);
  if (g) return g;
  if (e.t === 'INSERT') {
    const blk = doc.blocks[e.name];
    const polys = [], snaps = [];
    if (blk && depth < 10) {
      const bg = blockGeom(blk, doc, depth);
      for (let r = 0; r < (e.rows || 1); r++) for (let c = 0; c < (e.cols || 1); c++) {
        const M = insertMatrix(e, blk, c, r);
        for (const p of tPolys(bg.polys, M)) polys.push(p);
        if (bg.snaps.length < 4000) for (const s of bg.snaps) { const q = mApply(M, s[0], s[1]); snaps.push([q[0], q[1], s[2]]); }
      }
    }
    if (!e.dim && !e.table) snaps.push([e.x, e.y, 'ins']);
    for (const a of e.att || []) if (!a.inv) { const ga = rawGeom(a, doc); for (const p of ga.polys) polys.push(p); }
    g = { polys, snaps, bb: bbOf(polys) || [e.x, e.y, e.x, e.y] };
  } else {
    g = rawGeom(e, doc);
  }
  GC.set(e, g);
  return g;
}

// bbox barato (para INSERT usa la caja del bloque transformada)
const BB = new WeakMap();
export function entBBox(e, doc) {
  let b = BB.get(e);
  if (b !== undefined) return b;
  if (e.t === 'INSERT') {
    const blk = doc.blocks[e.name];
    b = null;
    if (blk) {
      const bg = blockGeom(blk, doc);
      if (bg.bb) {
        const corners = [];
        const [x0, y0, x1, y1] = bg.bb;
        for (const [r, c] of [[0, 0], [(e.rows || 1) - 1, (e.cols || 1) - 1], [0, (e.cols || 1) - 1], [(e.rows || 1) - 1, 0]]) {
          const M = insertMatrix(e, blk, c, r);
          corners.push(mApply(M, x0, y0), mApply(M, x1, y0), mApply(M, x1, y1), mApply(M, x0, y1));
        }
        b = bbOf([flat(corners)]);
      }
    }
    for (const a of e.att || []) { const ga = rawGeom(a, doc).bb; if (ga) b = b ? [Math.min(b[0], ga[0]), Math.min(b[1], ga[1]), Math.max(b[2], ga[2]), Math.max(b[3], ga[3])] : ga; }
    if (!b) b = [e.x, e.y, e.x, e.y];
  } else if (e.t === 'XLINE' || e.t === 'RAY') {
    b = null;
  } else {
    b = entGeom(e, doc).bb;
  }
  BB.set(e, b);
  return b;
}

export function docExtents(doc) {
  const xs = [], ys = [], xe = [], ye = [];
  for (const e of doc.ents) {
    if (e.hidden) continue;
    const L = doc.layers[e.ly];
    if (L && (!L.on || L.frozen)) continue;
    const b = entBBox(e, doc);
    if (!b) continue;
    xs.push(b[0]); ys.push(b[1]); xe.push(b[2]); ye.push(b[3]);
  }
  if (!xs.length) return null;
  // descartar valores extremos aislados (p. ej. entidades perdidas lejos)
  const robust = (lo, hi) => {
    const a = lo.slice().sort((p, q) => p - q), b = hi.slice().sort((p, q) => p - q);
    const n = a.length;
    if (n < 20) return [a[0], b[n - 1]];
    const q1 = a[Math.floor(n * 0.02)], q9 = b[Math.ceil(n * 0.98) - 1];
    const span = Math.max(q9 - q1, 1e-9);
    const mn = a.find((v) => v >= q1 - span * 2) ?? a[0];
    let mx = b[n - 1]; for (let i = n - 1; i >= 0; i--) { if (b[i] <= q9 + span * 2) { mx = b[i]; break; } }
    return [mn, mx];
  };
  const [x0, x1] = robust(xs, xe), [y0, y1] = robust(ys, ye);
  return [x0, y0, x1, y1];
}

// distancia de punto a polilínea (plana)
export function distPoly(p, x, y) {
  let best = Infinity;
  if (p.length === 2) return Math.hypot(p[0] - x, p[1] - y);
  for (let i = 0; i + 3 < p.length; i += 2) {
    const ax = p[i], ay = p[i + 1], bx = p[i + 2], by = p[i + 3];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let t = l2 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (d < best) best = d;
  }
  return best;
}

export function pointInPoly(p, x, y) {
  let inside = false;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const xi = p[i], yi = p[i + 1], xj = p[j], yj = p[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function entDist(e, doc, x, y) {
  const g = entGeom(e, doc);
  let d = Infinity;
  for (const p of g.polys) { const dd = distPoly(p, x, y); if (dd < d) d = dd; }
  if (e.t === 'TEXT' || e.t === 'MTEXT' || e.t === 'ATTDEF') { if (g.polys[0] && pointInPoly(g.polys[0], x, y)) d = 0; }
  if ((e.t === 'HATCH' || e.t === 'SOLID')) {
    let inside = false;
    for (const p of g.polys) if (pointInPoly(p, x, y)) inside = !inside;
    if (inside) d = Math.min(d, 1e-9 + 0.6 * (d === Infinity ? 0 : d));
  }
  return d;
}

// --- rayado: líneas del patrón recortadas por el contorno (par-impar) ---
export function hatchSegments(e, limit = 40000) {
  if (e.solid || !e.defs || !e.defs.length) return null;
  const loops = e.loops.map((l) => plinePts({ v: l, closed: true }));
  let bb = bbOf(loops.map(flat));
  if (!bb) return null;
  const segs = [];
  for (const d of e.defs) {
    const co = Math.cos(d.a), si = Math.sin(d.a);
    // marco de la línea: u = (co,si), n = (-si,co), origen en base
    const sp = d.ox * -si + d.oy * co; // separación perpendicular
    const sh = d.ox * co + d.oy * si; // desplazamiento a lo largo
    if (Math.abs(sp) < 1e-9) continue;
    const loc = loops.map((l) => l.map(([x, y]) => { const dx = x - d.bx, dy = y - d.by; return [dx * co + dy * si, -dx * si + dy * co]; }));
    let nmin = Infinity, nmax = -Infinity;
    for (const l of loc) for (const p of l) { if (p[1] < nmin) nmin = p[1]; if (p[1] > nmax) nmax = p[1]; }
    let k0 = Math.ceil(Math.min(nmin / sp, nmax / sp)), k1 = Math.floor(Math.max(nmin / sp, nmax / sp));
    if (k1 - k0 > 4000) return null;
    const dash = d.dash || [];
    const L = dash.reduce((s, v) => s + Math.abs(v), 0);
    for (let k = k0; k <= k1; k++) {
      const c = k * sp + 1e-9 * sp;
      const ts = [];
      for (const l of loc) for (let i = 0; i < l.length - 1; i++) {
        const a = l[i], b = l[i + 1];
        if ((a[1] > c) !== (b[1] > c)) ts.push(a[0] + (c - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
      }
      if (ts.length < 2) continue;
      ts.sort((p, q) => p - q);
      const phase0 = k * sh;
      for (let i = 0; i + 1 < ts.length; i += 2) {
        const t0 = ts[i], t1 = ts[i + 1];
        const emit = (a, b) => {
          const xa = d.bx + a * co - c * si, ya = d.by + a * si + c * co;
          const xb = d.bx + b * co - c * si, yb = d.by + b * si + c * co;
          segs.push(xa, ya, xb, yb);
        };
        if (!dash.length || L <= 1e-12) { emit(t0, t1); }
        else {
          if ((t1 - t0) / L > 2000) { emit(t0, t1); continue; }
          let t = phase0 + Math.floor((t0 - phase0) / L) * L;
          let guard = 0;
          while (t < t1 && guard++ < 5000) {
            for (const dl of dash) {
              const len = Math.abs(dl);
              const a = t, b = t + (dl === 0 ? L * 0.002 : len);
              if (dl >= 0) { const s0 = Math.max(a, t0), s1 = Math.min(b, t1); if (s1 > s0) emit(s0, s1); }
              t += len;
              if (t >= t1) break;
            }
          }
        }
        if (segs.length > limit * 4) return null;
      }
    }
  }
  return segs;
}

// --- snaps cercanos ---
export function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const r1 = bx - ax, r2 = by - ay, s1 = dx - cx, s2 = dy - cy;
  const den = r1 * s2 - r2 * s1;
  if (Math.abs(den) < 1e-14) return null;
  const t = ((cx - ax) * s2 - (cy - ay) * s1) / den;
  const u = ((cx - ax) * r2 - (cy - ay) * r1) / den;
  if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) return null;
  return [ax + t * r1, ay + t * r2];
}
