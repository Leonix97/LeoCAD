// Modelo interno ligero del dibujo + conversión desde LibreDWG + geometría
// Entidades: objetos planos (clonables). Cachés en WeakMap (ver geom.js).

export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;

export function newDoc(name = 'Nuevo dibujo.dxf') {
  return {
    name,
    units: 6, // metros por defecto en dibujos nuevos
    ltscale: 1,
    dimasz: 2.5,
    layers: { '0': { name: '0', aci: 7, rgb: null, lt: 'CONTINUOUS', on: true, frozen: false, locked: false } },
    layerOrder: ['0'],
    ltypes: {},
    blocks: {},
    ents: [],
    curLayer: '0',
    nextId: 1,
    skipped: {},
  };
}

// ---------- utilidades ----------
const num = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v : d);
const P = (p) => [num(p?.x), num(p?.y)];

function common(e, doc) {
  let c = e.colorIndex;
  if (typeof c !== 'number' || c < 0 || c > 257) c = 256;
  if (c === 257) c = 256;
  let lt = (e.lineType || '').toUpperCase();
  if (lt === 'BYLAYER') lt = '';
  const o = { id: doc.nextId++, ly: e.layer || '0', c, lt };
  // libredwg solo define "color" cuando la entidad usa color verdadero (RGB)
  if (typeof e.color === 'number' && e.color >= 0 && e.color <= 0xffffff) o.rgb = e.color;
  if (e.lineTypeScale && e.lineTypeScale !== 1) o.lts = e.lineTypeScale;
  if (e.isVisible === false) o.hidden = true;
  return o;
}

function ocsFlip(e) {
  const z = e?.extrusionDirection?.z;
  return typeof z === 'number' && z < -0.5;
}

// ---------- splines ----------
function deBoor(deg, cps, knots, w, t) {
  // NURBS por evaluación directa con funciones base (Cox–de Boor)
  const n = cps.length - 1;
  // encontrar span
  let span = deg;
  for (let i = deg; i <= n; i++) { if (t >= knots[i] && t < knots[i + 1]) { span = i; break; } if (i === n) span = n; }
  const N = new Array(deg + 1).fill(0);
  N[0] = 1;
  const left = new Array(deg + 1), right = new Array(deg + 1);
  for (let j = 1; j <= deg; j++) {
    left[j] = t - knots[span + 1 - j];
    right[j] = knots[span + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const den = right[r + 1] + left[j - r];
      const tmp = den === 0 ? 0 : N[r] / den;
      N[r] = saved + right[r + 1] * tmp;
      saved = left[j - r] * tmp;
    }
    N[j] = saved;
  }
  let x = 0, y = 0, ws = 0;
  for (let j = 0; j <= deg; j++) {
    const i = span - deg + j;
    if (i < 0 || i > n) continue;
    const wi = w ? (w[i] ?? 1) : 1;
    const b = N[j] * wi;
    x += cps[i][0] * b; y += cps[i][1] * b; ws += b;
  }
  if (ws === 0) return [cps[Math.min(span, n)][0], cps[Math.min(span, n)][1]];
  return [x / ws, y / ws];
}

export function evalSpline(s) {
  const pts = [];
  if (s.cp && s.cp.length >= 2 && s.kn && s.kn.length >= s.cp.length + (s.deg || 3) + 1) {
    const deg = s.deg || 3;
    const kn = s.kn;
    const t0 = kn[deg], t1 = kn[kn.length - deg - 1];
    const nseg = Math.min(2000, Math.max(24, s.cp.length * 10));
    for (let i = 0; i <= nseg; i++) {
      let t = t0 + (t1 - t0) * (i / nseg);
      if (i === nseg) t = t1 - 1e-12 * Math.max(1, Math.abs(t1));
      pts.push(deBoor(deg, s.cp, kn, s.wt, t));
    }
    return pts;
  }
  const fp = (s.fp && s.fp.length >= 2) ? s.fp : (s.cp || []);
  if (fp.length < 2) return fp.slice();
  if (fp.length === 2) return fp.slice();
  // Catmull-Rom centrípeta por los puntos de ajuste
  const ext = s.closed ? [fp[fp.length - 1], ...fp, fp[0], fp[1]] : [
    [2 * fp[0][0] - fp[1][0], 2 * fp[0][1] - fp[1][1]], ...fp,
    [2 * fp[fp.length - 1][0] - fp[fp.length - 2][0], 2 * fp[fp.length - 1][1] - fp[fp.length - 2][1]]];
  const segs = s.closed ? fp.length : fp.length - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = ext[i], p1 = ext[i + 1], p2 = ext[i + 2], p3 = ext[i + 3];
    for (let k = 0; k < 12; k++) {
      const t = k / 12, t2 = t * t, t3 = t2 * t;
      pts.push([
        0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  pts.push(s.closed ? fp[0].slice() : fp[fp.length - 1].slice());
  return pts;
}

// arco entre ángulos (rad) como puntos
export function arcPts(cx, cy, r, a1, a2, ccw = true, maxSeg = 0) {
  let sweep = ccw ? a2 - a1 : a1 - a2;
  while (sweep <= 0) sweep += Math.PI * 2;
  if (sweep > Math.PI * 2) sweep = Math.PI * 2;
  const n = maxSeg || Math.max(4, Math.min(256, Math.ceil(sweep / (Math.PI / 32))));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = a1 + (ccw ? 1 : -1) * sweep * (i / n);
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

// segmento con bulge -> {cx,cy,r,a1,a2,ccw}
export function bulgeArc(x1, y1, x2, y2, b) {
  const dx = x2 - x1, dy = y2 - y1;
  const c = Math.hypot(dx, dy);
  if (c < 1e-12 || !b) return null;
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const nx = -dy / c, ny = dx / c; // normal a la izquierda
  const d = (c / 2) * (1 - b * b) / (2 * b); // distancia con signo del centro hacia la izquierda
  const cx = mx + nx * d, cy = my + ny * d;
  const r = Math.hypot(x1 - cx, y1 - cy);
  return { cx, cy, r, a1: Math.atan2(y1 - cy, x1 - cx), a2: Math.atan2(y2 - cy, x2 - cx), ccw: b > 0 };
}

export function bulgePts(x1, y1, x2, y2, b) {
  if (!b || Math.abs(b) < 1e-9) return [[x1, y1], [x2, y2]];
  const a = bulgeArc(x1, y1, x2, y2, b);
  if (!a) return [[x1, y1], [x2, y2]];
  const pts = arcPts(a.cx, a.cy, a.r, a.a1, a.a2, a.ccw);
  pts[0] = [x1, y1]; pts[pts.length - 1] = [x2, y2];
  return pts;
}

// ---------- limpieza MTEXT ----------
export function mtextPlain(raw) {
  if (!raw) return '';
  let s = String(raw);
  s = s.replace(/\\\\/g, '\u0001').replace(/\\\{/g, '\u0002').replace(/\\\}/g, '\u0003');
  s = s.replace(/\\P/g, '\n').replace(/\\X/g, '\n').replace(/\\~/g, '\u00a0');
  s = s.replace(/\\S([^;]*?)[\^#\/]([^;]*?);/g, '$1/$2');
  s = s.replace(/\\[ACcFfHQTWpqx][^;\\{}]*;/g, '');
  s = s.replace(/\\[LlOoKkN]/g, '');
  s = s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/\\M\+[0-9A-Fa-f]{5}/g, '');
  s = s.replace(/[{}]/g, '');
  s = s.replace(/\u0001/g, '\\').replace(/\u0002/g, '{').replace(/\u0003/g, '}');
  return textCodes(s);
}

export function textCodes(s) {
  if (!s) return '';
  return String(s)
    .replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±')
    .replace(/%%[uUoOkK]/g, '').replace(/%%%/g, '%')
    .replace(/%%(\d{3})/g, (m, d) => String.fromCharCode(+d))
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}

export function plainToMtext(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\P');
}

// ---------- conversión de entidades ----------
function convText(e, base, isAttr) {
  const t = isAttr ? (e.text || {}) : e;
  const flip = ocsFlip(t) || ocsFlip(e);
  let [x, y] = P(t.startPoint);
  let [x2, y2] = P(t.endPoint);
  let rot = num(t.rotation);
  if (flip) { x = -x; x2 = -x2; rot = Math.PI - rot; }
  const o = Object.assign(base, {
    t: 'TEXT', x, y, x2, y2, h: num(t.textHeight, 1) || 1, rot,
    s: textCodes(t.text ?? ''), ha: num(t.halign), va: num(t.valign), wf: num(t.xScale, 1) || 1,
  });
  if (t.obliqueAngle) o.obl = t.obliqueAngle;
  if (t.styleName && t.styleName.toUpperCase() !== 'STANDARD') o.st = t.styleName;
  if ((t.generationFlag | 0) & 2) o.mx = true;
  if ((t.generationFlag | 0) & 4) o.my = true;
  return o;
}

function polyFromVerts(base, verts, closed, flip) {
  const v = [];
  for (const p of verts) {
    let x = num(p.x), y = num(p.y), b = num(p.bulge);
    if (flip) { x = -x; b = -b; }
    v.push([x, y, b]);
  }
  return Object.assign(base, { t: 'PLINE', v, closed: !!closed });
}

function hatchLoops(h, flip) {
  const loops = [];
  for (const path of h.boundaryPaths || []) {
    const loop = [];
    if (path.vertices) {
      for (const p of path.vertices) loop.push([num(p.x), num(p.y), num(p.bulge)]);
    } else if (path.edges) {
      for (const ed of path.edges) {
        if (ed.type === 1) {
          loop.push([num(ed.start?.x), num(ed.start?.y), 0]);
          if (path.edges.length === 1) loop.push([num(ed.end?.x), num(ed.end?.y), 0]);
        } else if (ed.type === 2) {
          const cx = num(ed.center?.x), cy = num(ed.center?.y), r = num(ed.radius);
          let a1 = num(ed.startAngle), a2 = num(ed.endAngle);
          const ccw = ed.isCCW !== false;
          if (!ccw) { a1 = -a1; a2 = -a2; }
          const pts = arcPts(cx, cy, r, a1, a2, ccw);
          // arco exacto como un vértice con bulge si cabe
          let sweep = ccw ? a2 - a1 : a1 - a2;
          while (sweep <= 0) sweep += Math.PI * 2;
          if (sweep < Math.PI * 2 - 1e-9) {
            const b = Math.tan(sweep / 4) * (ccw ? 1 : -1);
            loop.push([pts[0][0], pts[0][1], b]);
          } else {
            for (let i = 0; i < pts.length - 1; i++) loop.push([pts[i][0], pts[i][1], 0]);
          }
        } else if (ed.type === 3) {
          const cx = num(ed.center?.x), cy = num(ed.center?.y);
          const mx = num(ed.end?.x), my = num(ed.end?.y);
          const ratio = num(ed.lengthOfMinorAxis, 1);
          const R = Math.hypot(mx, my), rot = Math.atan2(my, mx);
          let a1 = num(ed.startAngle), a2 = num(ed.endAngle);
          const ccw = ed.isCCW !== false;
          if (!ccw) { a1 = -a1; a2 = -a2; }
          let sweep = ccw ? a2 - a1 : a1 - a2;
          while (sweep <= 0) sweep += Math.PI * 2;
          const n = 48;
          for (let i = 0; i < n; i++) {
            const t = a1 + (ccw ? 1 : -1) * sweep * i / n;
            const ex = R * Math.cos(t), ey = R * ratio * Math.sin(t);
            loop.push([cx + ex * Math.cos(rot) - ey * Math.sin(rot), cy + ex * Math.sin(rot) + ey * Math.cos(rot), 0]);
          }
        } else if (ed.type === 4) {
          const cp = (ed.controlPoints || []).map(P);
          const fp = (ed.fitDatum || []).map(P);
          const wt = (ed.controlPoints || []).map((p) => p.weight ?? 1);
          const pts = evalSpline({ deg: ed.degree || 3, cp, kn: ed.knots || [], wt, fp });
          for (let i = 0; i < pts.length - 1; i++) loop.push([pts[i][0], pts[i][1], 0]);
        }
      }
    }
    if (loop.length >= 2) {
      if (flip) for (const p of loop) { p[0] = -p[0]; p[2] = -p[2]; }
      loops.push(loop);
    }
  }
  return loops;
}

function convEnt(e, doc, out, ctx) {
  const t = e.type;
  const base = () => common(e, doc);
  const flip = ocsFlip(e);
  const fx = (x) => (flip ? -x : x);
  switch (t) {
    case 'LINE': {
      const o = base();
      out.push(Object.assign(o, { t: 'LINE', x1: num(e.startPoint?.x), y1: num(e.startPoint?.y), x2: num(e.endPoint?.x), y2: num(e.endPoint?.y) }));
      return;
    }
    case 'CIRCLE': {
      out.push(Object.assign(base(), { t: 'CIRCLE', x: fx(num(e.center?.x)), y: num(e.center?.y), r: num(e.radius) }));
      return;
    }
    case 'ARC': {
      let a1 = num(e.startAngle), a2 = num(e.endAngle);
      if (flip) { const n1 = Math.PI - a2, n2 = Math.PI - a1; a1 = n1; a2 = n2; }
      out.push(Object.assign(base(), { t: 'ARC', x: fx(num(e.center?.x)), y: num(e.center?.y), r: num(e.radius), a1, a2 }));
      return;
    }
    case 'ELLIPSE': {
      out.push(Object.assign(base(), {
        t: 'ELLIPSE', x: num(e.center?.x), y: num(e.center?.y), mx: num(e.majorAxisEndPoint?.x), my: num(e.majorAxisEndPoint?.y),
        ratio: num(e.axisRatio, 1), a1: num(e.startAngle), a2: num(e.endAngle, Math.PI * 2),
      }));
      return;
    }
    case 'LWPOLYLINE': {
      if (!e.vertices || e.vertices.length < 1) return;
      const o = polyFromVerts(base(), e.vertices, (e.flag & 512) !== 0, flip); // en DWG el bit 512 = cerrada
      if (e.constantWidth) o.w = e.constantWidth;
      out.push(o);
      return;
    }
    case 'POLYLINE2D':
    case 'POLYLINE3D': {
      const vs = e.vertices || [];
      const fl = e.flag | 0;
      if (fl & 64) { // polyface mesh -> caras como polilíneas cerradas
        const pos = vs.filter((v) => (v.flag & 64)).map((v) => [num(v.x), num(v.y)]);
        for (const f of vs.filter((v) => !(v.flag & 64) && (v.flag & 128))) {
          const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter((i) => i);
          const pts = idx.map((i) => pos[Math.abs(i) - 1]).filter(Boolean);
          if (pts.length >= 2) {
            const o = base();
            out.push(Object.assign(o, { t: 'PLINE', v: pts.map((p) => [fx(p[0]), p[1], 0]), closed: true }));
          }
        }
        return;
      }
      if (fl & 16) { ctx.skip('MALLA 3D'); return; }
      let use = vs;
      if (vs.some((v) => (v.flag & 8))) use = vs.filter((v) => (v.flag & 8));
      else use = vs.filter((v) => !(v.flag & 16));
      if (use.length < 1) return;
      const o = polyFromVerts(base(), use, (fl & 1) === 1, t === 'POLYLINE2D' && flip);
      if (t === 'POLYLINE3D') for (const v of o.v) v[2] = 0;
      if (e.startWidth && e.startWidth === e.endWidth) o.w = e.startWidth;
      out.push(o);
      return;
    }
    case 'SPLINE': {
      const o = base();
      Object.assign(o, {
        t: 'SPLINE', deg: e.degree || 3,
        cp: (e.controlPoints || []).map(P), kn: (e.knots || []).slice(),
        wt: e.weights && e.weights.length ? e.weights.slice() : null,
        fp: (e.fitPoints || []).map(P), closed: !!(e.flag & 1),
      });
      if (o.cp.length < 2 && o.fp.length < 2) return;
      out.push(o);
      return;
    }
    case 'POINT':
      out.push(Object.assign(base(), { t: 'POINT', x: num(e.position?.x), y: num(e.position?.y) }));
      return;
    case 'TEXT':
      out.push(convText(e, base(), false));
      return;
    case 'ATTDEF': {
      const o = convText(e, base(), true);
      o.t = 'ATTDEF'; o.tag = e.tag || ''; o.prompt = e.prompt || '';
      if (!e.text) Object.assign(o, convText(e, {}, false), { t: 'ATTDEF' });
      if ((e.flags | 0) & 1) o.inv = true;
      out.push(o);
      return;
    }
    case 'MTEXT': {
      let x = num(e.insertionPoint?.x), y = num(e.insertionPoint?.y);
      let rot = num(e.rotation);
      if (e.direction && (e.direction.x || e.direction.y)) rot = Math.atan2(e.direction.y, e.direction.x);
      if (flip) { x = -x; rot = Math.PI - rot; }
      out.push(Object.assign(base(), {
        t: 'MTEXT', x, y, h: num(e.textHeight, 1) || 1, w: num(e.rectWidth), rot,
        raw: e.text || '', s: mtextPlain(e.text || ''), att: num(e.attachmentPoint, 1) || 1,
        ls: num(e.lineSpacing, 1) || 1,
      }));
      return;
    }
    case 'INSERT': {
      const o = base();
      let x = num(e.insertionPoint?.x), y = num(e.insertionPoint?.y), rot = num(e.rotation), sx = num(e.xScale, 1) || 1;
      if (flip) { x = -x; rot = Math.PI - rot; sx = -sx; }
      Object.assign(o, {
        t: 'INSERT', name: e.name, x, y, sx, sy: num(e.yScale, 1) || 1, rot,
        cols: Math.max(1, e.columnCount | 0), rows: Math.max(1, e.rowCount | 0),
        cs: num(e.columnSpacing), rs: num(e.rowSpacing),
      });
      if (e.attribs && e.attribs.length) {
        o.att = [];
        for (const a of e.attribs) {
          const ab = common(a, doc);
          const ta = convText(a, ab, true);
          ta.t = 'ATTRIB'; ta.tag = a.tag || '';
          if ((a.flags | 0) & 1) ta.inv = true;
          o.att.push(ta);
        }
      }
      out.push(o);
      return;
    }
    case 'DIMENSION': {
      const o = base();
      Object.assign(o, { t: 'INSERT', name: e.name, x: 0, y: 0, sx: 1, sy: 1, rot: 0, cols: 1, rows: 1, cs: 0, rs: 0, dim: true });
      if (typeof e.measurement === 'number') o.meas = e.measurement;
      if (!e.name || !ctx.blockNames.has(e.name)) {
        // sin bloque: texto de cota simple
        const s = e.text && e.text !== '<>' ? mtextPlain(e.text) : (typeof e.measurement === 'number' ? (+e.measurement.toFixed(2)).toString() : '');
        if (s && e.textPoint) out.push(Object.assign(base(), { t: 'TEXT', x: num(e.textPoint.x), y: num(e.textPoint.y), x2: num(e.textPoint.x), y2: num(e.textPoint.y), h: doc.dimasz || 2.5, rot: num(e.textRotation), s, ha: 1, va: 2, wf: 1 }));
        return;
      }
      out.push(o);
      return;
    }
    case 'ACAD_TABLE': {
      const b = ctx.blockByHandle[e.blockRecordHandle];
      if (!b) { ctx.skip('TABLA'); return; }
      const o = base();
      const rot = e.directionVector && (e.directionVector.x || e.directionVector.y) ? Math.atan2(e.directionVector.y, e.directionVector.x) : 0;
      out.push(Object.assign(o, { t: 'INSERT', name: b.name, x: num(e.startPoint?.x), y: num(e.startPoint?.y), sx: 1, sy: 1, rot, cols: 1, rows: 1, cs: 0, rs: 0, table: true }));
      return;
    }
    case 'HATCH': {
      const loops = hatchLoops(e, flip);
      if (!loops.length) return;
      const o = Object.assign(base(), {
        t: 'HATCH', loops, solid: e.solidFill === 1 || (e.patternName || '').toUpperCase() === 'SOLID',
        pat: (e.patternName || 'SOLID').toUpperCase(), pscale: num(e.patternScale, 1) || 1, pang: num(e.patternAngle),
      });
      if (!o.solid && e.definitionLines && e.definitionLines.length) {
        o.defs = e.definitionLines.map((d) => ({
          a: flip ? Math.PI - num(d.angle) : num(d.angle), bx: fx(num(d.base?.x)), by: num(d.base?.y),
          ox: fx(num(d.offset?.x)), oy: num(d.offset?.y), dash: (d.dashLengths || []).slice(),
        }));
      }
      if (e.gradientFlag === 1) { o.solid = true; o.grad = true; }
      out.push(o);
      return;
    }
    case 'SOLID':
    case 'TRACE': {
      const c = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].map(P);
      if (flip) for (const p of c) p[0] = -p[0];
      out.push(Object.assign(base(), { t: 'SOLID', p: c }));
      return;
    }
    case '3DFACE': {
      const c = [e.corner1, e.corner2, e.corner3, e.corner4].filter(Boolean).map(P);
      out.push(Object.assign(base(), { t: 'PLINE', v: c.map((p) => [p[0], p[1], 0]), closed: true }));
      return;
    }
    case 'LEADER': {
      const pts = (e.vertices || []).map(P);
      if (pts.length < 2) return;
      out.push(Object.assign(base(), { t: 'LEADER', pts, arrow: e.isArrowheadEnabled !== false, asz: doc.dimasz || 2.5 }));
      return;
    }
    case 'MULTILEADER': {
      const o = base();
      const lines = [], dogs = [];
      for (const sec of e.leaderSections || []) {
        const last = sec.lastLeaderLinePoint ? P(sec.lastLeaderLinePoint) : null;
        for (const ll of sec.leaderLines || []) {
          const pts = (ll.vertices || []).map(P);
          if (last) pts.push(last);
          if (pts.length >= 2) lines.push(pts);
        }
        if (last && e.doglegEnabled !== false && sec.doglegVector) {
          const dl = num(sec.doglegLength, num(e.doglegLength));
          if (dl > 0) dogs.push([last, [last[0] + sec.doglegVector.x * dl, last[1] + sec.doglegVector.y * dl]]);
        }
      }
      Object.assign(o, { t: 'MLEADER', lines, dogs, asz: num(e.arrowheadSize, doc.dimasz || 2.5) });
      if (e.hasMText !== false && e.textContent) {
        o.tx = num(e.textAnchor?.x); o.ty = num(e.textAnchor?.y);
        o.th = num(e.textHeight, 1) || 1;
        o.raw = e.textContent; o.s = mtextPlain(e.textContent);
        o.tatt = num(e.textAttachmentPoint, 1) || 1;
        o.tw = num(e.textWidth);
        o.trot = e.textDirection ? Math.atan2(e.textDirection.y, e.textDirection.x) : num(e.textRotation);
      }
      if (!lines.length && !o.s) return;
      out.push(o);
      return;
    }
    case 'MLINE': {
      const vs = e.vertices || [];
      if (vs.length < 2) return;
      const nl = vs[0].lines?.length || 0;
      for (let li = 0; li < nl; li++) {
        const v = [];
        for (const vx of vs) {
          const off = num(vx.lines?.[li]?.segmentParams?.[0]);
          v.push([num(vx.vertex.x) + num(vx.miterDirection?.x) * off, num(vx.vertex.y) + num(vx.miterDirection?.y) * off, 0]);
        }
        out.push(Object.assign(base(), { t: 'PLINE', v, closed: !!(e.flags & 2) }));
      }
      return;
    }
    case 'XLINE':
    case 'RAY': {
      const p = e.firstPoint || e.basePoint || e.position || e.startPoint;
      const d = e.unitDirection || e.direction || e.unitDirectionVector;
      if (!p || !d) { ctx.skip(t); return; }
      out.push(Object.assign(base(), { t, x: num(p.x), y: num(p.y), dx: num(d.x), dy: num(d.y) }));
      return;
    }
    case 'ATTRIB':
    case 'VERTEX':
    case 'SEQEND':
    case 'VIEWPORT':
      return;
    default:
      ctx.skip(t);
  }
}

export function importDb(db, fileName) {
  const doc = newDoc(fileName);
  const h = db.header || {};
  doc.units = typeof h.INSUNITS === 'number' ? h.INSUNITS : 0;
  doc.ltscale = h.LTSCALE || 1;
  doc.dimasz = (h.DIMASZ || 2.5) * (h.DIMSCALE || 1);
  doc.layers = {};
  doc.layerOrder = [];
  for (const lt of db.tables?.LTYPE?.entries || []) {
    const nm = (lt.name || '').toUpperCase();
    if (!nm) continue;
    doc.ltypes[nm] = { name: lt.name, desc: lt.description || '', pat: (lt.pattern || []).map((p) => num(p.elementLength)) };
  }
  for (const l of db.tables?.LAYER?.entries || []) {
    if (!l.name || doc.layers[l.name]) continue;
    let aci = Math.abs(num(l.colorIndex, 7));
    let rgb = null;
    if (aci === 256 || aci === 0 || aci > 255) { rgb = typeof l.color === 'number' ? l.color : null; aci = 7; }
    doc.layers[l.name] = {
      name: l.name, aci, rgb, lt: (l.lineType || 'CONTINUOUS').toUpperCase(),
      on: !l.off && num(l.colorIndex, 7) >= 0, frozen: !!l.frozen, locked: !!l.locked,
    };
    doc.layerOrder.push(l.name);
  }
  if (!doc.layers['0']) { doc.layers['0'] = { name: '0', aci: 7, rgb: null, lt: 'CONTINUOUS', on: true, frozen: false, locked: false }; doc.layerOrder.unshift('0'); }

  const skipped = {};
  const ctx = {
    skip: (t) => { skipped[t] = (skipped[t] || 0) + 1; },
    blockNames: new Set(),
    blockByHandle: {},
  };
  const recs = db.tables?.BLOCK_RECORD?.entries || [];
  let msHandle = null;
  for (const b of recs) {
    ctx.blockByHandle[b.handle] = b;
    const up = (b.name || '').toUpperCase();
    if (up === '*MODEL_SPACE') msHandle = b.handle;
    else if (!up.startsWith('*PAPER_SPACE')) ctx.blockNames.add(b.name);
  }
  for (const b of recs) {
    const up = (b.name || '').toUpperCase();
    if (up === '*MODEL_SPACE' || up.startsWith('*PAPER_SPACE')) continue;
    const ents = [];
    const bctx = { ...ctx, skip: () => {} };
    for (const e of b.entities || []) {
      try { convEnt(e, doc, ents, bctx); } catch (err) { /* ignorar entidad dañada */ }
    }
    doc.blocks[b.name] = { name: b.name, bx: num(b.basePoint?.x), by: num(b.basePoint?.y), ents };
  }
  for (const e of db.entities || []) {
    if (msHandle && e.ownerBlockRecordSoftId && e.ownerBlockRecordSoftId !== msHandle) continue;
    if (e.isInPaperSpace) continue;
    try { convEnt(e, doc, doc.ents, ctx); } catch (err) { ctx.skip(e.type || '?'); }
  }
  // capas referenciadas que no existan
  const ensure = (n) => { if (n && !doc.layers[n]) { doc.layers[n] = { name: n, aci: 7, rgb: null, lt: 'CONTINUOUS', on: true, frozen: false, locked: false }; doc.layerOrder.push(n); } };
  for (const e of doc.ents) ensure(e.ly);
  for (const b of Object.values(doc.blocks)) for (const e of b.ents) ensure(e.ly);
  doc.skipped = skipped;
  doc.curLayer = doc.layers[h.CLAYER] ? h.CLAYER : '0';
  return doc;
}

// ---------- transformaciones (semejanza: rotación + escala uniforme + traslación) ----------
// M = {a,b,c,d,e,f}  x' = a x + c y + e ; y' = b x + d y + f   (sin espejo)
export function mTranslate(dx, dy) { return { a: 1, b: 0, c: 0, d: 1, e: dx, f: dy }; }
export function mRotateAbout(px, py, ang) {
  const co = Math.cos(ang), si = Math.sin(ang);
  return { a: co, b: si, c: -si, d: co, e: px - co * px + si * py, f: py - si * px - co * py };
}
export function mScaleAbout(px, py, k) { return { a: k, b: 0, c: 0, d: k, e: px - k * px, f: py - k * py }; }
const ap = (M, x, y) => [M.a * x + M.c * y + M.e, M.b * x + M.d * y + M.f];

function trText(o, M, k, th) {
  [o.x, o.y] = ap(M, o.x, o.y);
  if (o.x2 !== undefined) [o.x2, o.y2] = ap(M, o.x2, o.y2);
  o.h *= k; o.rot = (o.rot || 0) + th;
  return o;
}

export function cloneEnt(e) { return structuredClone(e); }

export function transformEnt(src, M) {
  const o = structuredClone(src);
  const k = Math.hypot(M.a, M.b);
  const th = Math.atan2(M.b, M.a);
  switch (o.t) {
    case 'LINE': [o.x1, o.y1] = ap(M, o.x1, o.y1); [o.x2, o.y2] = ap(M, o.x2, o.y2); break;
    case 'CIRCLE': [o.x, o.y] = ap(M, o.x, o.y); o.r *= k; break;
    case 'ARC': [o.x, o.y] = ap(M, o.x, o.y); o.r *= k; o.a1 += th; o.a2 += th; break;
    case 'ELLIPSE': [o.x, o.y] = ap(M, o.x, o.y); { const mx = M.a * o.mx + M.c * o.my, my = M.b * o.mx + M.d * o.my; o.mx = mx; o.my = my; } break;
    case 'PLINE': for (const v of o.v) { const p = ap(M, v[0], v[1]); v[0] = p[0]; v[1] = p[1]; } if (o.w) o.w *= k; break;
    case 'SPLINE': o.cp = o.cp.map((p) => ap(M, p[0], p[1])); o.fp = o.fp.map((p) => ap(M, p[0], p[1])); break;
    case 'POINT': [o.x, o.y] = ap(M, o.x, o.y); break;
    case 'TEXT': case 'ATTDEF': trText(o, M, k, th); break;
    case 'MTEXT': [o.x, o.y] = ap(M, o.x, o.y); o.h *= k; o.w *= k; o.rot += th; break;
    case 'INSERT':
      [o.x, o.y] = ap(M, o.x, o.y); o.rot += th; o.sx *= k; o.sy *= k; o.cs *= k; o.rs *= k;
      if (o.att) o.att = o.att.map((a) => trText(a, M, k, th));
      break;
    case 'HATCH':
      for (const l of o.loops) for (const v of l) { const p = ap(M, v[0], v[1]); v[0] = p[0]; v[1] = p[1]; }
      o.pscale *= k; o.pang += th;
      if (o.defs) for (const d of o.defs) {
        d.a += th; [d.bx, d.by] = ap(M, d.bx, d.by);
        const ox = M.a * d.ox + M.c * d.oy, oy = M.b * d.ox + M.d * d.oy; d.ox = ox; d.oy = oy;
        d.dash = d.dash.map((x) => x * k);
      }
      break;
    case 'SOLID': o.p = o.p.map((p) => ap(M, p[0], p[1])); break;
    case 'LEADER': o.pts = o.pts.map((p) => ap(M, p[0], p[1])); o.asz *= k; break;
    case 'MLEADER':
      o.lines = o.lines.map((l) => l.map((p) => ap(M, p[0], p[1]))); o.asz *= k;
      o.dogs = (o.dogs || []).map((l) => l.map((p) => ap(M, p[0], p[1])));
      if (o.s) { [o.tx, o.ty] = ap(M, o.tx, o.ty); o.th *= k; o.tw *= k; o.trot += th; }
      break;
    case 'XLINE': case 'RAY': {
      [o.x, o.y] = ap(M, o.x, o.y);
      const dx = M.a * o.dx + M.c * o.dy, dy = M.b * o.dx + M.d * o.dy, l = Math.hypot(dx, dy) || 1;
      o.dx = dx / l; o.dy = dy / l; break;
    }
  }
  return o;
}

// matriz de un INSERT (sin arreglo) -> {a..f}
export function insertMatrix(ins, blk, col = 0, row = 0) {
  const co = Math.cos(ins.rot || 0), si = Math.sin(ins.rot || 0);
  const sx = ins.sx || 1, sy = ins.sy || 1;
  const bx = blk ? blk.bx : 0, by = blk ? blk.by : 0;
  // local: (x - bx + col*cs/sx?) — el espaciado de arreglo está en unidades del dibujo, en ejes rotados
  const ox = col * (ins.cs || 0), oy = row * (ins.rs || 0);
  const a = co * sx, b = si * sx, c = -si * sy, d = co * sy;
  const e = ins.x + co * ox - si * oy - (a * bx + c * by);
  const f = ins.y + si * ox + co * oy - (b * bx + d * by);
  return { a, b, c, d, e, f };
}

export function mMul(A, B) { // A·B (aplica B primero)
  return {
    a: A.a * B.a + A.c * B.b, b: A.b * B.a + A.d * B.b,
    c: A.a * B.c + A.c * B.d, d: A.b * B.c + A.d * B.d,
    e: A.a * B.e + A.c * B.f + A.e, f: A.b * B.e + A.d * B.f + A.f,
  };
}
export const IDM = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
export function mApply(M, x, y) { return ap(M, x, y); }
export function mInvert(M) {
  const det = M.a * M.d - M.b * M.c;
  if (!det) return IDM;
  return {
    a: M.d / det, b: -M.b / det, c: -M.c / det, d: M.a / det,
    e: (M.c * M.f - M.d * M.e) / det, f: (M.b * M.e - M.a * M.f) / det,
  };
}

export const UNITS = { 0: '', 1: 'in', 2: 'ft', 4: 'mm', 5: 'cm', 6: 'm', 7: 'km', 14: 'dm' };
