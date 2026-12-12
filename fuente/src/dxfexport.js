// Exportación a DXF (AutoCAD 2007, AC1021) con @tarikjabiri/dxf
import {
  DxfWriter, point3d, Line, BoundingBox, HatchBoundaryPaths, HatchPolylineBoundary, vertex, pattern, MText, Attrib, SeqEnd, LayerFlags,
  HatchPredefinedPatterns,
} from '@tarikjabiri/dxf';
import { R2D, evalSpline } from './model.js';
import { docExtents, plinePts } from './geom.js';

// MTEXT largo: dividir en trozos de 250 caracteres (códigos 3 + 1), como pide la referencia DXF
MText.prototype.dxfyChild = function (dx) {
  dx.point3d(this.position);
  dx.push(40, this.height);
  dx.push(41, this.width);
  dx.push(71, this.attachmentPoint);
  dx.push(72, this.drawingDirection);
  dx.push(73, this.lineSpacingStyle);
  let v = String(this.value).replace(/\r?\n/g, '\\P');
  while (v.length > 250) {
    let cut = 250;
    // no cortar un par sustituto UTF-16
    const c = v.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
    dx.push(3, v.slice(0, cut)); v = v.slice(cut);
  }
  dx.push(1, v);
  dx.push(50, this.rotation);
  dx.textStyle(this.textStyle);
};

// XLINE / RAY (la librería no los trae): subclase de Line
class XLine extends Line {
  constructor(kind, base, dir, options) {
    super(base, dir, options);
    this.type = kind;
    this.subclassMarker = kind === 'RAY' ? 'AcDbRay' : 'AcDbXline';
  }
  boundingBox() { return BoundingBox.pointBBox(this.startPoint); }
}

const BAD = /[<>/\\":;?*|=`]/g;
const PREDEF = new Set(Object.values(HatchPredefinedPatterns));

export function exportDxf(doc) {
  const w = new DxfWriter();
  w.setUnits(doc.units || 0);
  w.setVariable('$LTSCALE', { 40: doc.ltscale || 1 });
  w.setVariable('$DIMASZ', { 40: doc.dimasz || 2.5 });
  const warn = {};
  const W = (k) => { warn[k] = (warn[k] || 0) + 1; };

  // nombres válidos
  const layerName = new Map();
  const ln = (n) => {
    if (layerName.has(n)) return layerName.get(n);
    let s = String(n || '0').replace(BAD, '_').trim() || '0';
    layerName.set(n, s); return s;
  };
  // tipos de línea usados
  const ltDone = new Set(['BYBLOCK', 'BYLAYER', 'CONTINUOUS']);
  const ltName = (lt) => {
    if (!lt) return undefined;
    const up = lt.toUpperCase();
    if (up === 'BYBLOCK') return 'ByBlock';
    if (up === 'BYLAYER' || up === '') return undefined;
    if (up === 'CONTINUOUS') return 'Continuous';
    const d = doc.ltypes[up];
    const nm = String(d ? d.name : lt).replace(BAD, '_');
    if (!ltDone.has(up)) {
      ltDone.add(up);
      if (d && d.pat && d.pat.length) w.tables.addLType(nm, d.desc || nm, d.pat.slice());
      else return 'Continuous';
    }
    return nm;
  };

  // capas
  const zero = w.layer('0');
  for (const n of doc.layerOrder) {
    const L = doc.layers[n];
    if (!L) continue;
    const lt = ltName(L.lt) || 'Continuous';
    let lay;
    if (ln(n) === '0') { lay = zero; lay.lineType = lt; }
    else {
      let flags = LayerFlags.None;
      if (L.frozen) flags |= LayerFlags.Frozen;
      if (L.locked) flags |= LayerFlags.Locked;
      lay = w.tables.addLayer(ln(n), L.aci || 7, lt, flags);
    }
    lay.colorNumber = (L.aci || 7) * (L.on ? 1 : -1);
    if (L.rgb != null) lay.trueColor = L.rgb;
  }
  const ensureLayer = (n) => { if (!doc.layers[n] && !w.layer(ln(n))) w.tables.addLayer(ln(n), 7, 'Continuous'); };
  w.setCurrentLayerName ? w.setCurrentLayerName(ln(doc.curLayer)) : null;

  // bloques usados (recursivo)
  const blockName = new Map();
  const usedNames = new Set();
  const bn = (n) => {
    if (blockName.has(n)) return blockName.get(n);
    let s = String(n).replace(/^\*/, 'ANON_').replace(BAD, '_') || 'BLOQUE';
    let s2 = s, i = 1;
    while (usedNames.has(s2.toUpperCase())) s2 = s + '_' + (i++);
    usedNames.add(s2.toUpperCase());
    blockName.set(n, s2); return s2;
  };
  const used = new Set();
  const collect = (ents) => { for (const e of ents) if (e.t === 'INSERT' && doc.blocks[e.name] && !used.has(e.name)) { used.add(e.name); collect(doc.blocks[e.name].ents); } };
  collect(doc.ents);

  const opts = (e) => {
    const o = { layerName: ln(e.ly) };
    ensureLayer(e.ly);
    if (e.rgb != null) { o.trueColor = e.rgb; o.colorNumber = nearestAci(e.rgb); }
    else if (e.c !== 256 && e.c != null) o.colorNumber = e.c;
    const lt = ltName(e.lt);
    if (lt) o.lineType = lt;
    if (e.lts && e.lts !== 1) o.lineTypeScale = e.lts;
    if (e.hidden) o.visible = false;
    return o;
  };
  const P = (x, y) => point3d(x, y, 0);
  const txt = (s) => String(s ?? '').replace(/\r?\n/g, ' ');

  const textOpts = (e) => {
    const o = opts(e);
    if (e.rot) o.rotation = e.rot * R2D;
    if (e.wf && e.wf !== 1) o.relativeXScaleFactor = e.wf;
    if (e.obl) o.obliqueAngle = e.obl * R2D;
    if (e.ha) o.horizontalAlignment = e.ha;
    if (e.va) o.verticalAlignment = e.va;
    if (e.ha || e.va) o.secondAlignmentPoint = P(e.x2, e.y2);
    let g = 0; if (e.mx) g |= 2; if (e.my) g |= 4; if (g) o.generationFlags = g;
    return o;
  };

  const hatchBoundary = (loops) => {
    const bp = new HatchBoundaryPaths();
    for (const l of loops) {
      if (l.length < 2) continue;
      bp.addPolylineBoundary(new HatchPolylineBoundary(l.map((v) => vertex(v[0], v[1], v[2] || 0))));
    }
    return bp;
  };

  function emit(M, e) {
    switch (e.t) {
      case 'LINE': M.addLine(P(e.x1, e.y1), P(e.x2, e.y2), opts(e)); break;
      case 'CIRCLE': M.addCircle(P(e.x, e.y), e.r, opts(e)); break;
      case 'ARC': M.addArc(P(e.x, e.y), e.r, e.a1 * R2D, e.a2 * R2D, opts(e)); break;
      case 'ELLIPSE': M.addEllipse(P(e.x, e.y), P(e.mx, e.my), e.ratio, e.a1, e.a2, opts(e)); break;
      case 'PLINE': {
        if (e.v.length < 2) { if (e.v.length === 1) M.addPoint(e.v[0][0], e.v[0][1], 0, opts(e)); break; }
        const o = opts(e);
        o.flags = e.closed ? 1 : 0;
        if (e.w) o.constantWidth = e.w;
        M.addLWPolyline(e.v.map((v) => ({ point: { x: v[0], y: v[1] }, bulge: v[2] || 0 })), o);
        break;
      }
      case 'SPLINE': {
        const ok = e.cp && e.cp.length >= (e.deg || 3) + 1 && e.kn && e.kn.length === e.cp.length + (e.deg || 3) + 1;
        if (ok) {
          const args = { controlPoints: e.cp.map((p) => P(p[0], p[1])), degreeCurve: e.deg || 3, knots: e.kn.slice(), flags: 8 | (e.closed ? 1 : 0) };
          if (e.wt && e.wt.length === e.cp.length && e.wt.some((x) => x !== 1)) { args.weights = e.wt.slice(); args.flags |= 4; }
          M.addSpline(args, opts(e));
        } else {
          const pts = evalSpline(e);
          const o = opts(e); o.flags = e.closed ? 1 : 0;
          M.addLWPolyline(pts.map((p) => ({ point: { x: p[0], y: p[1] } })), o);
          W('splines como polilínea');
        }
        break;
      }
      case 'POINT': M.addPoint(e.x, e.y, 0, opts(e)); break;
      case 'TEXT': M.addText(P(e.x, e.y), e.h, txt(e.s), textOpts(e)); break;
      case 'ATTDEF': {
        const a = M.addAttdef(P(e.x, e.y), e.h, txt(e.tag || 'TAG'), txt(e.s), textOpts(e));
        if (e.prompt != null && 'prompt' in a) a.prompt = e.prompt;
        break;
      }
      case 'MTEXT': {
        const o = opts(e);
        o.attachmentPoint = e.att || 1;
        if (e.w) o.width = e.w;
        if (e.rot) o.rotation = e.rot; // MTEXT: radianes
        const m = M.addMText(P(e.x, e.y), e.h, e.raw || e.s || '', o);
        if (e.ls && e.ls !== 1) m.lineSpacingStyle = 1;
        break;
      }
      case 'INSERT': {
        if (!doc.blocks[e.name]) { W('bloques faltantes'); break; }
        const o = opts(e);
        o.scaleFactor = { x: e.sx || 1, y: e.sy || 1, z: 1 };
        if (e.rot) o.rotationAngle = e.rot * R2D;
        if ((e.cols || 1) > 1 || (e.rows || 1) > 1) { o.columnCount = e.cols; o.rowCount = e.rows; o.columnSpacing = e.cs; o.rowSpacing = e.rs; }
        const ins = M.addInsert(bn(e.name), P(e.x, e.y), o);
        const atts = (e.att || []).filter((a) => a.tag);
        if (atts.length) {
          ins.attributesFollowFlag = 1;
          for (const a of atts) {
            const at = M.addEntity(new Attrib(P(a.x, a.y), a.h, txt(a.tag), txt(a.s), textOpts(a)));
            at.ownerBlockRecord = ins.handle;
          }
          const se = M.addEntity(new SeqEnd());
          se.ownerBlockRecord = ins.handle;
          se.layerName = ln(e.ly);
        }
        if (e.dim) W('cotas como bloque');
        break;
      }
      case 'HATCH': {
        const o = opts(e);
        let fill;
        if (e.solid) fill = pattern({ name: 'SOLID' });
        else {
          const name = PREDEF.has(e.pat) ? e.pat : 'ANSI31';
          if (name !== e.pat) W('patrones de sombreado reemplazados');
          fill = pattern({ name, angle: (e.pang || 0) * R2D || 1e-9, scale: e.pscale || 1 });
        }
        M.addHatch(hatchBoundary(e.loops), fill, o);
        break;
      }
      case 'SOLID':
        // e.p ya está en orden de contorno (1-2-4-3)
        M.addHatch(hatchBoundary([e.p.map((p) => [p[0], p[1], 0])]), pattern({ name: 'SOLID' }), opts(e));
        break;
      case 'LEADER':
      case 'MLEADER': {
        const lines = e.t === 'LEADER' ? [e.pts] : e.lines;
        for (const l of lines) {
          M.addLWPolyline(l.map((p) => ({ point: { x: p[0], y: p[1] } })), opts(e));
          if (e.t === 'MLEADER' || e.arrow) {
            const a = arrowTri(l[0], l[1], e.asz);
            if (a) M.addHatch(hatchBoundary([a]), pattern({ name: 'SOLID' }), opts(e));
          }
        }
        for (const l of e.dogs || []) M.addLWPolyline(l.map((p) => ({ point: { x: p[0], y: p[1] } })), opts(e));
        if (e.t === 'MLEADER' && e.s) {
          const o = opts(e); o.attachmentPoint = e.tatt || 1; if (e.tw) o.width = e.tw; if (e.trot) o.rotation = e.trot;
          M.addMText(P(e.tx, e.ty), e.th, e.raw || e.s, o);
        }
        W('directrices como líneas y texto');
        break;
      }
      case 'XLINE': case 'RAY':
        M.addEntity(new XLine(e.t, P(e.x, e.y), P(e.dx, e.dy), opts(e)));
        break;
    }
  }

  // definiciones de bloque
  for (const name of used) {
    const b = doc.blocks[name];
    const blk = w.addBlock(bn(name));
    blk.basePoint = point3d(b.bx || 0, b.by || 0, 0);
    for (const e of b.ents) { try { emit(blk, e); } catch (err) { W('objetos con error'); } }
  }
  // espacio modelo
  for (const e of doc.ents) { try { emit(w.modelSpace, e); } catch (err) { console.warn(err, e); W('objetos con error'); } }

  // vista inicial: extensión real del dibujo
  const ex = docExtents(doc);
  if (ex) {
    w.modelSpace.centerView = () => ({ x: (ex[0] + ex[2]) / 2, y: (ex[1] + ex[3]) / 2, z: 0 });
    w.modelSpace.viewHeight = () => Math.max(ex[3] - ex[1], (ex[2] - ex[0]) * 0.6, 1) * 1.1;
    w.setVariable('$EXTMIN', { 10: ex[0], 20: ex[1], 30: 0 });
    w.setVariable('$EXTMAX', { 10: ex[2], 20: ex[3], 30: 0 });
  }
  const text = w.stringify();
  const wl = Object.keys(warn).filter((k) => k !== 'cotas como bloque' && k !== 'directrices como líneas y texto');
  return { text, warnings: wl.join(', '), notes: warn };
}

function arrowTri(p0, p1, sz) {
  if (!p0 || !p1 || !(sz > 0)) return null;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], l = Math.hypot(dx, dy);
  if (l < 1e-12) return null;
  const ux = dx / l, uy = dy / l, w = sz / 6;
  return [[p0[0], p0[1], 0], [p0[0] + ux * sz - uy * w, p0[1] + uy * sz + ux * w, 0], [p0[0] + ux * sz + uy * w, p0[1] + uy * sz - ux * w, 0]];
}

function nearestAci(rgb) {
  // aproximación simple a ACI para visores que no leen color verdadero
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  const base = [[255, 0, 0, 1], [255, 255, 0, 2], [0, 255, 0, 3], [0, 255, 255, 4], [0, 0, 255, 5], [255, 0, 255, 6], [255, 255, 255, 7], [128, 128, 128, 8], [192, 192, 192, 9]];
  let best = 7, bd = Infinity;
  for (const [R, G, B, c] of base) { const d = (R - r) ** 2 + (G - g) ** 2 + (B - b) ** 2; if (d < bd) { bd = d; best = c; } }
  return best;
}
