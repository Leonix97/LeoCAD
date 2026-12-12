// LeoCat — aplicación principal
import { Renderer } from './render.js';
import { icon } from './icons.js';
import { ACI } from './aci.js';
import {
  newDoc, transformEnt, mTranslate, mRotateAbout, mScaleAbout, D2R, R2D, UNITS, plainToMtext, mtextPlain, insertMatrix,
} from './model.js';
import { entGeom, entBBox, entDist, distPoly, segIntersect, plinePts, docExtents } from './geom.js';

const $ = (id) => document.getElementById(id);
const cv = $('cv');
const ren = new Renderer(cv);

const S = {
  doc: null,
  sel: [],
  tool: null,
  snapOn: true,
  orthoOn: false,
  undo: [], redo: [],
  dirty: false,
  cur: null, // cursor en el mundo (crosshair)
  snap: null, // snap activo
  hover: false,
  textH: 0,
};

// ---------------- utilidades ----------------
const dec = () => ({ 4: 1, 5: 2, 6: 3, 14: 2 }[S.doc?.units] ?? 3);
const fmt = (v, d = dec()) => (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d);
const fmtN = (v, d = dec()) => { const s = fmt(v, d); return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s; };
const unit = () => UNITS[S.doc?.units] || '';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hexc = (n) => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
const isTouchLike = () => matchMedia('(pointer: coarse)').matches;

function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function loading(on, msg) { $('loading').classList.toggle('show', !!on); if (msg) $('loadMsg').textContent = msg; }

// ---------------- botón atrás (Android) ----------------
// Se mantiene una sola entrada "guardia" en el historial. Al pulsar atrás se cierra
// lo que esté abierto (diálogo, hoja, herramienta, selección) y se vuelve a armar la guardia.
const uiStack = [];
function pushUI(name, closeFn) { uiStack.push({ name, closeFn }); }
function popUI(name) {
  const i = uiStack.map((u) => u.name).lastIndexOf(name);
  if (i >= 0) uiStack.splice(i, 1);
}
let backArmed = false, exitWarned = 0;
function armBack() { if (!backArmed) { history.pushState({ leocatGuard: 1 }, ''); backArmed = true; } }
window.addEventListener('popstate', () => {
  backArmed = false;
  const u = uiStack.pop();
  if (u) { u.closeFn(); armBack(); return; }
  if (S.sel && S.sel.length) { S.sel = []; updateSelUI(); requestDraw(); armBack(); return; }
  if (S.doc && Date.now() - exitWarned > 2500) { exitWarned = Date.now(); toast('Pulsa atrás otra vez para salir'); armBack(); return; }
  history.back();
});

// ---------------- IndexedDB (autoguardado) ----------------
const idb = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('leocat', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
  async set(k, v) { const db = await this.open(); return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); },
};
let saveTimer = 0;
function scheduleAutosave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(autosaveNow, 1500);
}
async function autosaveNow() {
  clearTimeout(saveTimer);
  if (!S.doc) return;
  try { await idb.set('last', { doc: S.doc, at: Date.now(), dirty: S.dirty }); } catch (e) { console.warn('autoguardado', e); }
}
document.addEventListener('visibilitychange', () => { if (document.hidden && S.doc) autosaveNow(); });

// ---------------- worker LibreDWG ----------------
let worker = null, reqId = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (ev) => {
    const m = ev.data, p = pending.get(m.id);
    if (!p) return;
    if (m.progress) { p.progress?.(m.progress); return; }
    pending.delete(m.id);
    m.ok ? p.res(m) : p.rej(new Error(m.error || 'Error'));
  };
  worker.onerror = (e) => { for (const p of pending.values()) p.rej(new Error('El motor DWG falló: ' + (e.message || ''))); pending.clear(); worker = null; };
  return worker;
}
function workerCall(msg, progress, transfer) {
  const id = ++reqId;
  return new Promise((res, rej) => { pending.set(id, { res, rej, progress }); getWorker().postMessage({ ...msg, id }, transfer || []); });
}
function warmEngine() { workerCall({ cmd: 'warm' }).catch(() => {}); }

// ---------------- abrir / nuevo ----------------
async function openBuffer(buf, name) {
  loading(true, 'Abriendo ' + name + '…');
  try {
    const r = await workerCall({ cmd: 'open', buf, name }, (p) => { $('loadMsg').textContent = p; }, [buf]);
    $('loadMsg').textContent = 'Preparando dibujo…';
    await new Promise((r2) => setTimeout(r2, 16));
    setDoc(r.doc, false);
    const sk = Object.entries(r.doc.skipped || {});
    if (sk.length) {
      const n = sk.reduce((s, [, v]) => s + v, 0);
      toast(`Abierto. ${n} objeto(s) no soportado(s) se omitieron (${sk.map(([k]) => k).slice(0, 4).join(', ')})`, 5000);
    } else toast('Abierto: ' + r.doc.ents.length.toLocaleString('es') + ' objetos');
  } catch (e) {
    console.error(e);
    alertDlg('No se pudo abrir', esc(e.message || e) + '<p class="hint">Verifica que sea un DWG (R13 a 2018+) o DXF válido. Los DWG de versiones muy antiguas (R12 o anteriores) no son compatibles.</p>');
  } finally { loading(false); }
}

async function openFile(f) {
  if (!f) return;
  if (f.size > 120 * 1024 * 1024) { alertDlg('Archivo muy grande', 'Este archivo pesa más de 120 MB y probablemente no quepa en la memoria del celular.'); return; }
  const buf = await f.arrayBuffer();
  await openBuffer(buf, f.name || 'dibujo.dwg');
}

function setDoc(doc, keepView) {
  S.doc = doc;
  S.sel = []; S.undo = []; S.redo = []; S.dirty = false;
  cancelTool(true);
  ren.setDoc(doc, keepView);
  if (keepView && doc.view) { ren.s = doc.view.s; ren.rcx = doc.view.rcx; ren.rcy = doc.view.rcy; ren.O = doc.view.O; ren.rebuild(); }
  $('welcome').classList.add('hide');
  updateTitle(); updateUndo(); updateSelUI(); setPrompt();
  S.textH = 0;
  requestDraw();
  scheduleAutosave();
}

function updateTitle() {
  const d = S.doc;
  if (!d) return;
  $('fname').textContent = (S.dirty ? '• ' : '') + d.name;
  const parts = [];
  if (d.srcType) parts.push(d.srcType);
  parts.push(d.ents.length.toLocaleString('es') + ' obj');
  parts.push('Capa: ' + d.curLayer);
  if (unit()) parts.push(unit());
  $('finfo').textContent = parts.join(' · ');
  document.title = (S.dirty ? '• ' : '') + d.name + ' — LeoCat';
}

// ---------------- dibujo ----------------
let rafPending = false, gesture = null, snapCanvas = null;
function requestDraw() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; drawNow(); });
}
function drawNow() {
  if (gesture && gesture.useSnap && snapCanvas) {
    const ctx = ren.ctx, d = ren.dpr, g = gesture;
    const k = ren.s / g.s0;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = ren.dark ? '#1d232b' : '#ffffff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    const W = ren.W, H = ren.H;
    const dx = W / 2 - (W / 2) * k + (g.rcx0 - ren.rcx) * ren.s;
    const dy = H / 2 - (H / 2) * k - (g.rcy0 - ren.rcy) * ren.s;
    ctx.drawImage(snapCanvas, dx * d, dy * d, cv.width * k, cv.height * k);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    drawOverlay(ctx);
    return;
  }
  ren.draw(drawOverlay);
}

function takeSnapshot() {
  if (!snapCanvas) snapCanvas = document.createElement('canvas');
  snapCanvas.width = cv.width; snapCanvas.height = cv.height;
  ren.draw(null);
  snapCanvas.getContext('2d').drawImage(cv, 0, 0);
}

function drawOverlay(ctx) {
  if (!S.doc) return;
  // selección
  if (S.sel.length) {
    ren.drawSelection(ctx, S.sel);
    ctx.setTransform(ren.dpr, 0, 0, ren.dpr, 0, 0);
    if (!S.tool || S.tool.id === 'select') drawGrips(ctx);
  }
  // vista previa de herramienta
  const t = S.tool;
  if (t && t.preview) {
    ctx.save();
    t.preview(ctx, effPoint());
    ctx.restore();
  }
  // snap
  if (S.snap && t && t.pointTool) drawSnapMark(ctx, S.snap);
  // cruz
  if (t && t.pointTool && S.cur) {
    const p = effPoint();
    const [sx, sy] = ren.w2s(p[0], p[1]);
    ctx.strokeStyle = ren.dark ? 'rgba(255,255,255,.9)' : 'rgba(0,0,0,.85)';
    ctx.lineWidth = 1;
    const L = isTouchLike() ? 34 : 22;
    ctx.beginPath();
    ctx.moveTo(sx - L, sy + 0.5); ctx.lineTo(sx - 5, sy + 0.5); ctx.moveTo(sx + 5, sy + 0.5); ctx.lineTo(sx + L, sy + 0.5);
    ctx.moveTo(sx + 0.5, sy - L); ctx.lineTo(sx + 0.5, sy - 5); ctx.moveTo(sx + 0.5, sy + 5); ctx.lineTo(sx + 0.5, sy + L);
    ctx.stroke();
    ctx.strokeRect(sx - 4.5, sy - 4.5, 9, 9);
  }
  if (S.winRect) {
    const r = S.winRect;
    const cross = r.x1 < r.x0;
    ctx.fillStyle = cross ? 'rgba(46,204,143,.12)' : 'rgba(47,140,255,.12)';
    ctx.strokeStyle = cross ? '#2ecc8f' : '#2f8cff';
    ctx.setLineDash(cross ? [6, 4] : []);
    ctx.lineWidth = 1.5;
    const x = Math.min(r.x0, r.x1), y = Math.min(r.y0, r.y1), w = Math.abs(r.x1 - r.x0), h = Math.abs(r.y1 - r.y0);
    ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h); ctx.setLineDash([]);
  }
}

function drawSnapMark(ctx, sn) {
  const [x, y] = ren.w2s(sn[0], sn[1]);
  ctx.strokeStyle = '#ffd54a'; ctx.lineWidth = 2;
  ctx.beginPath();
  const r = 8;
  switch (sn[2]) {
    case 'mid': ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r * 0.8); ctx.lineTo(x - r, y + r * 0.8); ctx.closePath(); break;
    case 'cen': ctx.arc(x, y, r, 0, Math.PI * 2); break;
    case 'qua': ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath(); break;
    case 'int': ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); break;
    case 'ins': ctx.rect(x - r, y - r, r * 2, r * 2); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); break;
    case 'nod': ctx.arc(x, y, r, 0, Math.PI * 2); ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); break;
    default: ctx.rect(x - r, y - r, r * 2, r * 2);
  }
  ctx.stroke();
}

// ---------------- pinzamientos (grips) ----------------
function gripsOf(e) {
  const g = [];
  switch (e.t) {
    case 'LINE': g.push({ x: e.x1, y: e.y1, k: 'p1' }, { x: e.x2, y: e.y2, k: 'p2' }, { x: (e.x1 + e.x2) / 2, y: (e.y1 + e.y2) / 2, k: 'move' }); break;
    case 'PLINE': if (e.v.length <= 400) e.v.forEach((v, i) => g.push({ x: v[0], y: v[1], k: 'v' + i })); break;
    case 'CIRCLE': g.push({ x: e.x, y: e.y, k: 'move' }, { x: e.x + e.r, y: e.y, k: 'rad' }); break;
    case 'ARC': g.push({ x: e.x, y: e.y, k: 'move' }); break;
    case 'TEXT': case 'MTEXT': case 'POINT': case 'ELLIPSE': g.push({ x: e.x, y: e.y, k: 'move' }); break;
    case 'INSERT': if (!e.dim && !e.table) g.push({ x: e.x, y: e.y, k: 'move' }); else { const b = entBBox(e, S.doc); if (b) g.push({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, k: 'move' }); } break;
  }
  return g;
}
function drawGrips(ctx) {
  if (S.sel.length > 30) return;
  ctx.fillStyle = '#2f8cff'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1;
  for (const e of S.sel) for (const g of gripsOf(e)) {
    const [x, y] = ren.w2s(g.x, g.y);
    ctx.fillRect(x - 5, y - 5, 10, 10); ctx.strokeRect(x - 5.5, y - 5.5, 11, 11);
  }
}
function hitGrip(sx, sy) {
  if (!S.sel.length || S.sel.length > 30) return null;
  let best = null, bd = isTouchLike() ? 26 : 12;
  for (const e of S.sel) for (const g of gripsOf(e)) {
    const [x, y] = ren.w2s(g.x, g.y);
    const d = Math.hypot(x - sx, y - sy);
    if (d < bd) { bd = d; best = { e, g }; }
  }
  return best;
}

// ---------------- visibilidad / búsqueda ----------------
function layerOk(e, forEdit) {
  const L = S.doc.layers[e.ly];
  if (!L) return true;
  if (!L.on || L.frozen) return false;
  if (forEdit && L.locked) return false;
  return !e.hidden;
}

function pick(sx, sy) {
  const [wx, wy] = ren.s2w(sx, sy);
  const tol = (isTouchLike() ? 16 : 8) / ren.s;
  let best = null, bd = tol;
  const ents = S.doc.ents;
  for (let i = ents.length - 1; i >= 0; i--) {
    const e = ents[i];
    if (!layerOk(e, true)) continue;
    if (e.t === 'XLINE' || e.t === 'RAY') {
      const L = 1e9; const d = distPoly([e.x - (e.t === 'RAY' ? 0 : e.dx * L), e.y - (e.t === 'RAY' ? 0 : e.dy * L), e.x + e.dx * L, e.y + e.dy * L], wx, wy);
      if (d < bd) { bd = d; best = e; }
      continue;
    }
    const b = entBBox(e, S.doc);
    if (!b || wx < b[0] - tol || wx > b[2] + tol || wy < b[1] - tol || wy > b[3] + tol) continue;
    const d = entDist(e, S.doc, wx, wy);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}

function segRect(ax, ay, bx, by, x0, y0, x1, y1) {
  const inR = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  if (inR(ax, ay) || inR(bx, by)) return true;
  return !!(segIntersect(ax, ay, bx, by, x0, y0, x1, y0) || segIntersect(ax, ay, bx, by, x1, y0, x1, y1) ||
    segIntersect(ax, ay, bx, by, x1, y1, x0, y1) || segIntersect(ax, ay, bx, by, x0, y1, x0, y0));
}

function windowSelect(r) {
  const [ax, ay] = ren.s2w(r.x0, r.y0), [bx, by] = ren.s2w(r.x1, r.y1);
  const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
  const crossing = r.x1 < r.x0;
  const out = [];
  for (const e of S.doc.ents) {
    if (!layerOk(e, true)) continue;
    const b = entBBox(e, S.doc);
    if (!b) continue;
    if (b[0] >= x0 && b[2] <= x1 && b[1] >= y0 && b[3] <= y1) { out.push(e); continue; }
    if (!crossing) continue;
    if (b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1) continue;
    const g = entGeom(e, S.doc);
    let hit = false;
    for (const p of g.polys) {
      for (let i = 0; i + 3 < p.length && !hit; i += 2) hit = segRect(p[i], p[i + 1], p[i + 2], p[i + 3], x0, y0, x1, y1);
      if (p.length === 2 && !hit) hit = p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
      if (hit) break;
    }
    if (hit) out.push(e);
  }
  return out;
}

// ---------------- referencia a objetos (snap) ----------------
function findSnap(sx, sy) {
  if (!S.snapOn || !S.doc) return null;
  const R = isTouchLike() ? 24 : 16;
  const [wx, wy] = ren.s2w(sx, sy);
  const tol = R / ren.s;
  const cands = [];
  for (const e of S.doc.ents) {
    if (!layerOk(e, false)) continue;
    const b = entBBox(e, S.doc);
    if (!b) continue;
    if (wx < b[0] - tol || wx > b[2] + tol || wy < b[1] - tol || wy > b[3] + tol) continue;
    cands.push(e);
    if (cands.length > 250) break;
  }
  let best = null, bd = R;
  const W = { end: 1, int: 1, nod: 1, ins: 1, mid: 1, cen: 1.15, qua: 1.2 };
  const consider = (x, y, k) => {
    const [px, py] = ren.w2s(x, y);
    const d = Math.hypot(px - sx, py - sy) * (W[k] || 1);
    if (d < bd) { bd = d; best = [x, y, k]; }
  };
  const segs = [];
  for (const e of cands) {
    const g = entGeom(e, S.doc);
    for (const s of g.snaps) consider(s[0], s[1], s[2]);
    for (const p of g.polys) {
      for (let i = 0; i + 3 < p.length; i += 2) {
        const ax = p[i], ay = p[i + 1], bx = p[i + 2], by = p[i + 3];
        if (Math.max(ax, bx) < wx - tol || Math.min(ax, bx) > wx + tol || Math.max(ay, by) < wy - tol || Math.min(ay, by) > wy + tol) continue;
        segs.push([ax, ay, bx, by]);
        if (segs.length > 400) break;
      }
    }
  }
  if (S.tool && S.tool.extraSnaps) for (const s of S.tool.extraSnaps()) consider(s[0], s[1], s[2]);
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
    const a = segs[i], b = segs[j];
    const q = segIntersect(a[0], a[1], a[2], a[3], b[0], b[1], b[2], b[3]);
    if (q) consider(q[0], q[1], 'int');
  }
  return best;
}

function effPoint() {
  if (S.snap) return [S.snap[0], S.snap[1]];
  if (!S.cur) return [0, 0];
  const t = S.tool;
  const last = t && t.lastPoint && t.lastPoint();
  if (S.orthoOn && last) {
    const dx = S.cur[0] - last[0], dy = S.cur[1] - last[1];
    return Math.abs(dx) >= Math.abs(dy) ? [S.cur[0], last[1]] : [last[0], S.cur[1]];
  }
  return S.cur;
}

function setCursorScreen(sx, sy) {
  S.cur = ren.s2w(sx, sy);
  S.curS = [sx, sy];
  S.snap = findSnap(sx, sy);
  updateCoords();
}

function updateCoords() {
  const el = $('coords');
  if (S.tool && S.tool.pointTool && S.cur) {
    const p = effPoint();
    const snapName = { end: 'Extremo', mid: 'Punto medio', cen: 'Centro', int: 'Intersección', ins: 'Inserción', qua: 'Cuadrante', nod: 'Punto' }[S.snap?.[2]] || '';
    let s = `X ${fmt(p[0])}  Y ${fmt(p[1])}`;
    const last = S.tool.lastPoint && S.tool.lastPoint();
    if (last) { const d = Math.hypot(p[0] - last[0], p[1] - last[1]); const a = Math.atan2(p[1] - last[1], p[0] - last[0]) * R2D; s += `\nL ${fmt(d)}  ∠ ${((a + 360) % 360).toFixed(1)}°`; }
    if (snapName) s += '\n◆ ' + snapName;
    el.textContent = s; el.style.whiteSpace = 'pre'; el.style.display = '';
  } else if (S.doc && S.hover && S.mouseW) {
    el.textContent = `X ${fmt(S.mouseW[0])}  Y ${fmt(S.mouseW[1])}`; el.style.display = '';
  } else el.style.display = 'none';
}

// ---------------- edición y deshacer ----------------
function snapshot() { return { ents: S.doc.ents, layers: structuredClone(S.doc.layers), layerOrder: S.doc.layerOrder.slice(), curLayer: S.doc.curLayer }; }
function restore(st) { const d = S.doc; d.ents = st.ents; d.layers = st.layers; d.layerOrder = st.layerOrder; d.curLayer = st.curLayer; }
function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 50) S.undo.shift(); S.redo = []; }
function changed(rebuild = true) {
  S.dirty = true;
  if (rebuild) ren.rebuild();
  updateTitle(); updateUndo(); updateSelUI(); requestDraw(); scheduleAutosave();
}
function updateUndo() { $('bUndo').disabled = !S.undo.length; $('bRedo').disabled = !S.redo.length; }
function doUndo() {
  if (!S.undo.length) return;
  if (S.tool && S.tool.id !== 'select') cancelTool();
  S.redo.push(snapshot()); restore(S.undo.pop()); S.sel = []; changed(); renderLayers();
}
function doRedo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot()); restore(S.redo.pop()); S.sel = []; changed(); renderLayers();
}

function mk(t, props) {
  const d = S.doc;
  return Object.assign({ id: d.nextId++, ly: d.curLayer, c: 256, lt: '' }, { t }, props);
}
function addEnts(list) {
  if (!list.length) return;
  pushUndo(); S.doc.ents = S.doc.ents.concat(list);
  ren.appendEnts(list);
  changed(false);
}
function replaceEnts(map, newSel) {
  pushUndo();
  S.doc.ents = S.doc.ents.map((e) => map.get(e) || e);
  if (newSel) S.sel = newSel; else S.sel = S.sel.map((e) => map.get(e) || e);
  changed();
}
function deleteSel() {
  if (!S.sel.length) return;
  const set = new Set(S.sel);
  const n = S.sel.length;
  pushUndo(); S.doc.ents = S.doc.ents.filter((e) => !set.has(e)); S.sel = []; changed();
  toast(n + ' objeto(s) borrado(s)');
}
function transformSel(M, copy) {
  if (copy) {
    const news = S.sel.map((e) => Object.assign(transformEnt(e, M), { id: S.doc.nextId++ }));
    addEnts(news);
    return news;
  }
  const map = new Map();
  for (const e of S.sel) map.set(e, transformEnt(e, M));
  replaceEnts(map);
  return [...map.values()];
}

// ---------------- entrada numérica / coordenadas ----------------
function parsePointInput(str, last) {
  const s = str.trim().replace(/\s+/g, '');
  if (!s) return null;
  let m;
  if ((m = s.match(/^@?(-?[\d.]+)<(-?[\d.]+)$/))) {
    const rel = s.startsWith('@') || !!last;
    const d = +m[1], a = +m[2] * D2R;
    const b = rel && last ? last : [0, 0];
    return [b[0] + d * Math.cos(a), b[1] + d * Math.sin(a)];
  }
  if ((m = s.match(/^(@?)(-?[\d.]+)[,;](-?[\d.]+)$/))) {
    const x = +m[2], y = +m[3];
    if (m[1] && last) return [last[0] + x, last[1] + y];
    return [x, y];
  }
  if ((m = s.match(/^(-?[\d.]+)$/)) && last) {
    const d = +m[1];
    const p = effPoint();
    let dx = p[0] - last[0], dy = p[1] - last[1];
    const l = Math.hypot(dx, dy);
    if (l < 1e-12) { dx = 1; dy = 0; } else { dx /= l; dy /= l; }
    return [last[0] + dx * d, last[1] + dy * d];
  }
  return null;
}

// ---------------- herramientas ----------------
function setPrompt(html) {
  const t = S.tool;
  $('prompt').innerHTML = html ?? (t && t.prompt ? t.prompt() : (S.doc ? (S.sel.length ? `<b>${S.sel.length}</b> seleccionado(s). Toca otro objeto para agregar, o un espacio vacío para limpiar.` : 'Toca un objeto para seleccionarlo. Arrastra para mover la vista, pellizca para zoom.') : ''));
  const pt = t && t.pointTool;
  $('cmdIn').style.display = t && t.input ? '' : 'none';
  $('cmdIn').placeholder = (t && t.inputHint) || 'x,y';
  $('bDone').style.display = t && t.done ? '' : 'none';
  $('bDone').textContent = (t && t.doneLabel) || 'Terminar';
  $('bCancel').style.display = t && t.id !== 'select' ? '' : 'none';
  $('bPlace').classList.toggle('show', !!(pt && isTouchLike()));
  updateCoords();
}

function placePoint(p) {
  const t = S.tool;
  if (!t || !t.onPoint) return;
  t.onPoint(p);
  setPrompt();
  requestDraw();
}

function startTool(id, opts) {
  if (!S.doc) return;
  const factory = TOOLS[id];
  if (!factory) return;
  if (S.tool && S.tool.id !== 'select') cancelTool(true);
  const t = factory(opts || {});
  if (!t) return;
  t.id = id;
  S.tool = t;
  if (t.pointTool) {
    // cursor inicial: centro de pantalla o el pinzamiento
    const at = opts && opts.at;
    if (at) { const [sx, sy] = ren.w2s(at[0], at[1]); setCursorScreen(sx, sy); }
    else if (!S.cur || !S.curS) setCursorScreen(ren.W / 2, ren.H / 2);
    else { const [sx, sy] = ren.w2s(S.cur[0], S.cur[1]); if (sx < 0 || sy < 0 || sx > ren.W || sy > ren.H) setCursorScreen(ren.W / 2, ren.H / 2); else setCursorScreen(sx, sy); }
  }
  if (id !== 'select') pushUI('tool', () => cancelTool(true, true));
  renderTools(); updateSelUI(); setPrompt(); requestDraw();
}

function cancelTool(silent, fromPop) {
  const t = S.tool;
  if (t && t.id !== 'select') {
    if (t.cancel) t.cancel();
    if (!fromPop) popUI('tool');
  }
  S.tool = TOOLS.select();
  S.tool.id = 'select';
  S.snap = null; S.winRect = null;
  renderTools(); updateSelUI(); setPrompt(); requestDraw();
}

function finishTool() {
  const t = S.tool;
  if (t && t.done) t.done();
}

function needSelection(next) {
  if (S.sel.length) return true;
  toast('Primero selecciona uno o más objetos');
  return false;
}

const defTextH = () => {
  if (S.textH) return S.textH;
  const h = 18 / ren.s; // ~18 px en pantalla
  const p = 10 ** Math.floor(Math.log10(h));
  const n = h / p;
  return (n < 1.5 ? 1 : n < 3.5 ? 2.5 : n < 7.5 ? 5 : 10) * p;
};

function ghost(ctx, M) {
  // dibuja la selección transformada por M (en el mundo)
  const { out, fills, boxes } = ren.selectionPath(S.sel);
  const O = ren.O;
  // M en espacio de render: T(-O) M T(O)
  const e = M.a * O.x + M.c * O.y + M.e - O.x, f = M.b * O.x + M.d * O.y + M.f - O.y;
  ren.setWorldTransform(ctx);
  ctx.transform(M.a, M.b, M.c, M.d, e, f);
  ctx.strokeStyle = '#ffd54a'; ctx.lineWidth = 1.5 / ren.s / Math.hypot(M.a, M.b); ctx.setLineDash([]);
  ctx.globalAlpha = 0.8; ctx.stroke(out); ctx.globalAlpha = 0.25; ctx.fillStyle = '#ffd54a'; ctx.fill(fills, 'evenodd'); ctx.globalAlpha = 1;
  ctx.setTransform(ren.dpr, 0, 0, ren.dpr, 0, 0);
  for (const t of boxes) {
    const x = t.x + O.x, y = t.y + O.y;
    const px = M.a * x + M.c * y + M.e, py = M.b * x + M.d * y + M.f;
    const [sx, sy] = ren.w2s(px, py);
    ctx.fillStyle = '#ffd54a'; ctx.fillRect(sx - 2, sy - 2, 4, 4);
  }
}

function rubber(ctx, pts, close, color = '#ffd54a') {
  if (pts.length < 2) return;
  ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([]);
  ctx.beginPath();
  pts.forEach((p, i) => { const [x, y] = ren.w2s(p[0], p[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  if (close) ctx.closePath();
  ctx.stroke();
}
function label(ctx, p, text) {
  const [x, y] = ren.w2s(p[0], p[1]);
  ctx.font = '600 13px Roboto, Arial, sans-serif';
  const w = ctx.measureText(text).width + 12;
  ctx.fillStyle = 'rgba(10,14,19,.85)'; ctx.fillRect(x + 10, y - 26, w, 22);
  ctx.fillStyle = '#ffd54a'; ctx.fillText(text, x + 16, y - 10);
}
function polyArea(pts) { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
function polyLen(pts, close) { let l = 0; for (let i = 0; i < pts.length - (close ? 0 : 1); i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; l += Math.hypot(q[0] - p[0], q[1] - p[1]); } return l; }

const TOOLS = {
  select: () => ({}),
  window: () => ({ prompt: () => 'Arrastra un rectángulo. <b>Izq→der</b>: objetos completos dentro. <b>Der→izq</b>: los que toque.', done: () => cancelTool(), doneLabel: 'Listo' }),

  line: () => {
    const t = { pointTool: true, pts: [], input: true, inputHint: 'x,y · @dx,dy · L<ang' };
    t.lastPoint = () => t.pts[t.pts.length - 1];
    t.prompt = () => t.pts.length ? 'Siguiente punto de la <b>línea</b> (o escribe largo / @dx,dy). <b>C</b> cierra.' : 'Primer punto de la <b>línea</b>';
    t.onPoint = (p) => {
      if (t.pts.length) addEnts([mk('LINE', { x1: t.pts[t.pts.length - 1][0], y1: t.pts[t.pts.length - 1][1], x2: p[0], y2: p[1] })]);
      t.pts.push(p);
    };
    t.onInput = (s) => {
      if (/^c$/i.test(s.trim()) && t.pts.length >= 3) { t.onPoint(t.pts[0]); cancelTool(); return true; }
      const p = parsePointInput(s, t.lastPoint()); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => { if (t.pts.length) { rubber(ctx, [t.lastPoint(), p]); const l = t.lastPoint(); label(ctx, p, fmt(Math.hypot(p[0] - l[0], p[1] - l[1]))); } };
    t.extraSnaps = () => t.pts.map((p) => [p[0], p[1], 'end']);
    t.done = () => cancelTool();
    return t;
  },

  pline: () => {
    const t = { pointTool: true, pts: [], input: true, inputHint: 'x,y · @dx,dy · L<ang' };
    t.lastPoint = () => t.pts[t.pts.length - 1];
    t.prompt = () => t.pts.length ? `Siguiente vértice (${t.pts.length}). <b>Terminar</b> la crea; <b>C</b> la cierra.` : 'Primer vértice de la <b>polilínea</b>';
    t.onPoint = (p) => { t.pts.push(p); };
    const commit = (closed) => {
      if (t.pts.length >= 2) addEnts([mk('PLINE', { v: t.pts.map((p) => [p[0], p[1], 0]), closed })]);
      t.pts = []; cancelTool();
    };
    t.onInput = (s) => {
      if (/^c$/i.test(s.trim())) { commit(true); return true; }
      if (/^u$/i.test(s.trim())) { t.pts.pop(); requestDraw(); return true; }
      const p = parsePointInput(s, t.lastPoint()); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => { if (t.pts.length) { rubber(ctx, [...t.pts, p]); const l = t.lastPoint(); label(ctx, p, fmt(Math.hypot(p[0] - l[0], p[1] - l[1]))); } };
    t.extraSnaps = () => t.pts.map((p) => [p[0], p[1], 'end']);
    t.done = () => commit(false);
    return t;
  },

  rect: () => {
    const t = { pointTool: true, pts: [], input: true, inputHint: '@ancho,alto' };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? 'Esquina opuesta (o escribe <b>@ancho,alto</b>)' : 'Primera esquina del <b>rectángulo</b>';
    const box = (a, b) => [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      addEnts([mk('PLINE', { v: box(t.pts[0], p).map((q) => [q[0], q[1], 0]), closed: true })]);
      t.pts = [];
    };
    t.onInput = (s) => { const p = parsePointInput(s, t.pts[0]); if (p) { placePoint(p); return true; } return false; };
    t.preview = (ctx, p) => { if (t.pts.length) { rubber(ctx, box(t.pts[0], p), true); label(ctx, p, `${fmtN(Math.abs(p[0] - t.pts[0][0]))} × ${fmtN(Math.abs(p[1] - t.pts[0][1]))}`); } };
    t.done = () => cancelTool();
    return t;
  },

  circle: () => {
    const t = { pointTool: true, pts: [], input: true, inputHint: 'radio' };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? 'Toca un punto del borde o escribe el <b>radio</b>' : 'Centro del <b>círculo</b>';
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      const r = Math.hypot(p[0] - t.pts[0][0], p[1] - t.pts[0][1]);
      if (r > 0) addEnts([mk('CIRCLE', { x: t.pts[0][0], y: t.pts[0][1], r })]);
      t.pts = [];
    };
    t.onInput = (s) => {
      if (t.pts.length && /^[\d.]+$/.test(s.trim())) { const r = +s; if (r > 0) { addEnts([mk('CIRCLE', { x: t.pts[0][0], y: t.pts[0][1], r })]); t.pts = []; setPrompt(); } return true; }
      const p = parsePointInput(s, t.pts[0]); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => {
      if (!t.pts.length) return;
      const c = t.pts[0], r = Math.hypot(p[0] - c[0], p[1] - c[1]);
      const [sx, sy] = ren.w2s(c[0], c[1]);
      ctx.strokeStyle = '#ffd54a'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(sx, sy, r * ren.s, 0, Math.PI * 2); ctx.stroke();
      rubber(ctx, [c, p]); label(ctx, p, 'R ' + fmt(r));
    };
    t.done = () => cancelTool();
    return t;
  },

  text: () => {
    const t = { pointTool: true, pts: [], input: true, inputHint: 'x,y' };
    t.prompt = () => 'Toca dónde va el <b>texto</b> (esquina inferior izquierda)';
    t.onInput = (s) => { const p = parsePointInput(s, null); if (p) { placePoint(p); return true; } return false; };
    t.onPoint = async (p) => {
      const r = await ask('Nuevo texto', [
        { id: 's', label: 'Texto', type: 'textarea', value: '' },
        { id: 'h', label: 'Altura (' + (unit() || 'unidades') + ')', type: 'number', value: fmtN(defTextH(), 4) },
        { id: 'a', label: 'Rotación (°)', type: 'number', value: '0' },
      ], 'Crear');
      if (!r || !r.s.trim()) return;
      const h = +r.h > 0 ? +r.h : defTextH();
      S.textH = h;
      const lines = r.s.replace(/\r/g, '').split('\n');
      if (lines.length > 1) addEnts([mk('MTEXT', { x: p[0], y: p[1] + h, h, w: 0, rot: (+r.a || 0) * D2R, raw: plainToMtext(r.s), s: r.s, att: 1, ls: 1 })]);
      else addEnts([mk('TEXT', { x: p[0], y: p[1], x2: p[0], y2: p[1], h, rot: (+r.a || 0) * D2R, s: r.s, ha: 0, va: 0, wf: 1 })]);
    };
    t.done = () => cancelTool();
    return t;
  },

  measure: () => {
    const t = { pointTool: true, pts: [], res: null, input: true, inputHint: 'x,y · @dx,dy' };
    t.lastPoint = () => (t.pts.length === 1 ? t.pts[0] : null);
    t.onInput = (s) => { const p = parsePointInput(s, t.lastPoint()); if (p) { placePoint(p); return true; } return false; };
    t.prompt = () => t.res ? `Distancia <b>${fmt(t.res.d)}</b> ${unit()} · ΔX ${fmt(t.res.dx)} · ΔY ${fmt(t.res.dy)} · ∠ ${t.res.a.toFixed(2)}°` : t.pts.length ? 'Segundo punto' : 'Primer punto a <b>medir</b>';
    t.onPoint = (p) => {
      if (t.pts.length !== 1) { t.pts = [p]; t.res = null; return; }
      t.pts.push(p);
      const [a, b] = t.pts;
      t.res = { d: Math.hypot(b[0] - a[0], b[1] - a[1]), dx: b[0] - a[0], dy: b[1] - a[1], a: ((Math.atan2(b[1] - a[1], b[0] - a[0]) * R2D) + 360) % 360 };
    };
    t.preview = (ctx, p) => {
      if (t.pts.length === 1) { rubber(ctx, [t.pts[0], p], false, '#4df0b0'); label(ctx, p, fmt(Math.hypot(p[0] - t.pts[0][0], p[1] - t.pts[0][1]))); }
      if (t.pts.length === 2) { rubber(ctx, t.pts, false, '#4df0b0'); label(ctx, t.pts[1], fmt(t.res.d)); }
    };
    t.done = () => cancelTool();
    t.doneLabel = 'Salir';
    return t;
  },

  area: () => {
    const t = { pointTool: true, pts: [], closed: false, input: true, inputHint: 'x,y' };
    t.lastPoint = () => t.pts[t.pts.length - 1];
    t.prompt = () => {
      if (t.pts.length < 3) return `Toca los vértices del <b>área</b> (${t.pts.length})`;
      const A = Math.abs(polyArea(t.pts)), P = polyLen(t.pts, true);
      return `Área <b>${fmtN(A)}</b> ${unit() ? unit() + '²' : ''} · Perímetro <b>${fmtN(P)}</b>`;
    };
    t.onPoint = (p) => { if (t.closed) { t.pts = []; t.closed = false; } t.pts.push(p); };
    t.onInput = (s) => { const p = parsePointInput(s, t.lastPoint()); if (p) { placePoint(p); return true; } return false; };
    t.preview = (ctx, p) => {
      const pts = t.closed ? t.pts : [...t.pts, p];
      if (pts.length >= 3) {
        ctx.beginPath(); pts.forEach((q, i) => { const [x, y] = ren.w2s(q[0], q[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.closePath();
        ctx.fillStyle = 'rgba(77,240,176,.18)'; ctx.fill();
      }
      rubber(ctx, pts, true, '#4df0b0');
    };
    t.extraSnaps = () => t.pts.map((p) => [p[0], p[1], 'end']);
    t.done = () => { if (t.pts.length >= 3 && !t.closed) { t.closed = true; setPrompt(); requestDraw(); toast(t.prompt().replace(/<[^>]+>/g, ''), 5000); } else cancelTool(); };
    t.doneLabel = 'Cerrar';
    return t;
  },

  move: () => {
    if (!needSelection()) return null;
    const t = { pointTool: true, pts: [], input: true, inputHint: '@dx,dy · distancia' };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? 'Punto de <b>destino</b> (o @dx,dy / distancia)' : `<b>Mover</b> ${S.sel.length} objeto(s): punto base`;
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      transformSel(mTranslate(p[0] - t.pts[0][0], p[1] - t.pts[0][1]), false);
      cancelTool();
    };
    t.onInput = (s) => { const p = parsePointInput(s, t.pts[0]); if (p) { placePoint(p); return true; } return false; };
    t.preview = (ctx, p) => { if (t.pts.length) { ghost(ctx, mTranslate(p[0] - t.pts[0][0], p[1] - t.pts[0][1])); rubber(ctx, [t.pts[0], p]); } };
    return t;
  },

  copy: () => {
    if (!needSelection()) return null;
    const t = { pointTool: true, pts: [], input: true, inputHint: '@dx,dy · distancia', n: 0 };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? `Destino de la <b>copia</b>${t.n ? ` (${t.n} hechas)` : ''}` : `<b>Copiar</b> ${S.sel.length} objeto(s): punto base`;
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      const keep = S.sel;
      transformSel(mTranslate(p[0] - t.pts[0][0], p[1] - t.pts[0][1]), true);
      S.sel = keep; t.n++;
    };
    t.onInput = (s) => { const p = parsePointInput(s, t.pts[0]); if (p) { placePoint(p); return true; } return false; };
    t.preview = (ctx, p) => { if (t.pts.length) { ghost(ctx, mTranslate(p[0] - t.pts[0][0], p[1] - t.pts[0][1])); rubber(ctx, [t.pts[0], p]); } };
    t.done = () => cancelTool();
    return t;
  },

  rotate: () => {
    if (!needSelection()) return null;
    const t = { pointTool: true, pts: [], input: true, inputHint: 'ángulo °' };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? 'Escribe el <b>ángulo</b> (°, antihorario) o toca un punto' : `<b>Rotar</b> ${S.sel.length} objeto(s): punto base`;
    const angTo = (p) => Math.atan2(p[1] - t.pts[0][1], p[0] - t.pts[0][0]);
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      transformSel(mRotateAbout(t.pts[0][0], t.pts[0][1], angTo(p)), false); cancelTool();
    };
    t.onInput = (s) => {
      if (t.pts.length && /^-?[\d.]+$/.test(s.trim())) { transformSel(mRotateAbout(t.pts[0][0], t.pts[0][1], +s * D2R), false); cancelTool(); return true; }
      const p = parsePointInput(s, null); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => { if (t.pts.length) { ghost(ctx, mRotateAbout(t.pts[0][0], t.pts[0][1], angTo(p))); rubber(ctx, [t.pts[0], p]); label(ctx, p, ((angTo(p) * R2D + 360) % 360).toFixed(1) + '°'); } };
    return t;
  },

  scale: () => {
    if (!needSelection()) return null;
    const t = { pointTool: true, pts: [], input: true, inputHint: 'factor' };
    t.lastPoint = () => t.pts[0];
    t.prompt = () => t.pts.length ? 'Escribe el <b>factor</b> de escala (p. ej. 2 o 0.5)' : `<b>Escalar</b> ${S.sel.length} objeto(s): punto base`;
    t.onPoint = (p) => {
      if (!t.pts.length) { t.pts.push(p); return; }
      const k = Math.hypot(p[0] - t.pts[0][0], p[1] - t.pts[0][1]);
      if (k > 0) { transformSel(mScaleAbout(t.pts[0][0], t.pts[0][1], k), false); cancelTool(); }
    };
    t.onInput = (s) => {
      if (t.pts.length && /^[\d.]+$/.test(s.trim()) && +s > 0) { transformSel(mScaleAbout(t.pts[0][0], t.pts[0][1], +s), false); cancelTool(); return true; }
      const p = parsePointInput(s, null); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => { if (t.pts.length) { const k = Math.hypot(p[0] - t.pts[0][0], p[1] - t.pts[0][1]); if (k > 0) ghost(ctx, mScaleAbout(t.pts[0][0], t.pts[0][1], k)); label(ctx, p, '× ' + fmtN(k, 3)); } };
    return t;
  },

  stretch: ({ e, g }) => {
    const t = { pointTool: true, input: true, inputHint: '@dx,dy · x,y' };
    const base = [g.x, g.y];
    t.lastPoint = () => base;
    t.prompt = () => g.k === 'move' ? 'Nueva posición' : g.k === 'rad' ? 'Nuevo radio (toca o escribe)' : 'Nueva posición del <b>pinzamiento</b>';
    const apply = (p) => {
      const o = structuredClone(e);
      if (g.k === 'move') return transformEnt(e, mTranslate(p[0] - base[0], p[1] - base[1]));
      if (g.k === 'p1') { o.x1 = p[0]; o.y1 = p[1]; }
      else if (g.k === 'p2') { o.x2 = p[0]; o.y2 = p[1]; }
      else if (g.k === 'rad') { o.r = Math.max(1e-9, Math.hypot(p[0] - e.x, p[1] - e.y)); }
      else if (g.k[0] === 'v') { const i = +g.k.slice(1); o.v[i][0] = p[0]; o.v[i][1] = p[1]; }
      return o;
    };
    t.onPoint = (p) => { const n = apply(p); replaceEnts(new Map([[e, n]]), [n]); cancelTool(); };
    t.onInput = (s) => {
      if (g.k === 'rad' && /^[\d.]+$/.test(s.trim())) { t.onPoint([e.x + +s, e.y]); return true; }
      const p = parsePointInput(s, base); if (p) { placePoint(p); return true; } return false;
    };
    t.preview = (ctx, p) => {
      const n = apply(p);
      const { out, fills } = ren.selectionPath([n]);
      ren.setWorldTransform(ctx); ctx.strokeStyle = '#ffd54a'; ctx.lineWidth = 1.5 / ren.s; ctx.stroke(out); ctx.globalAlpha = .25; ctx.fillStyle = '#ffd54a'; ctx.fill(fills, 'evenodd'); ctx.globalAlpha = 1;
      ctx.setTransform(ren.dpr, 0, 0, ren.dpr, 0, 0);
      rubber(ctx, [base, p]);
    };
    return t;
  },
};

// ---------------- barra de herramientas ----------------
const TOOLBAR = [
  ['select', 'select', 'Selec.'], ['window', 'window', 'Ventana'], '|',
  ['line', 'line', 'Línea'], ['pline', 'pline', 'Polilínea'], ['rect', 'rect', 'Rectáng.'], ['circle', 'circle', 'Círculo'], ['text', 'text', 'Texto'], '|',
  ['measure', 'measure', 'Medir'], ['area', 'area', 'Área'],
];
function renderTools() {
  const el = $('tools');
  const cur = S.tool ? S.tool.id : 'select';
  el.innerHTML = TOOLBAR.map((x) => x === '|' ? '<div class="vsep"></div>' : `<button class="tb ${cur === x[0] ? 'on' : ''}" data-t="${x[0]}">${icon(x[1])}<span>${x[2]}</span></button>`).join('');
}
$('tools').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-t]');
  if (!b) return;
  const id = b.dataset.t;
  if (id === 'select') cancelTool(); else startTool(id);
});

const SELBAR = [['props', 'props', 'Propied.'], ['move', 'move', 'Mover'], ['copy', 'copy', 'Copiar'], ['rotate', 'rotate', 'Rotar'], ['scale', 'scale', 'Escala'], ['del', 'trash', 'Borrar', 'dang'], ['clear', 'close', 'Quitar']];
function updateSelUI() {
  const show = S.sel.length > 0 && (!S.tool || S.tool.id === 'select' || S.tool.id === 'window');
  $('selbar').style.display = show ? 'flex' : 'none';
  $('tools').style.display = show ? 'none' : 'flex';
  if (show) {
    $('selbar').innerHTML = `<div class="count">${S.sel.length}</div>` + SELBAR.map((x) => `<button class="tb ${x[3] || ''}" data-s="${x[0]}">${icon(x[1])}<span>${x[2]}</span></button>`).join('');
  }
  if (!S.tool || S.tool.id === 'select') setPrompt();
}
$('selbar').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-s]');
  if (!b) return;
  const a = b.dataset.s;
  if (a === 'del') deleteSel();
  else if (a === 'clear') { S.sel = []; updateSelUI(); requestDraw(); }
  else if (a === 'props') openProps();
  else startTool(a);
});

// ---------------- punteros (táctil + mouse) ----------------
const ptrs = new Map();
let one = null; // estado de un dedo
function rel(ev) { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; }

cv.addEventListener('pointerdown', (ev) => {
  if (!S.doc) return;
  cv.setPointerCapture(ev.pointerId);
  const p = rel(ev);
  ptrs.set(ev.pointerId, { p, type: ev.pointerType });
  if (ptrs.size === 2) {
    // inicio de pellizco
    one = null; S.winRect = null;
    const [a, b] = [...ptrs.values()];
    gesture = { kind: 'pinch', d0: Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]), m0: [(a.p[0] + b.p[0]) / 2, (a.p[1] + b.p[1]) / 2], s0: ren.s, rcx0: ren.rcx, rcy0: ren.rcy, useSnap: ren.lastMs > 22 };
    gesture.s0v = ren.s; gesture.rcx0v = ren.rcx; gesture.rcy0v = ren.rcy;
    if (gesture.useSnap) takeSnapshot();
    return;
  }
  if (ptrs.size > 2) return;
  const t = S.tool;
  const mouse = ev.pointerType === 'mouse';
  one = { id: ev.pointerId, start: p, last: p, moved: false, mouse, button: ev.button, t0: performance.now() };
  if (mouse && (ev.button === 1 || ev.button === 2)) { one.mode = 'pan'; return; }
  if (t && t.pointTool) {
    if (mouse) { one.mode = 'mouse-point'; setCursorScreen(p[0], p[1]); }
    else { one.mode = 'cursor'; one.cur0 = S.curS ? S.curS.slice() : [p[0], p[1] - 60]; }
    requestDraw();
    return;
  }
  if (t && t.id === 'window') { one.mode = 'win'; S.winRect = { x0: p[0], y0: p[1], x1: p[0], y1: p[1] }; return; }
  // seleccionar: ¿pinzamiento?
  const gh = hitGrip(p[0], p[1]);
  if (gh) { one.mode = 'grip'; one.grip = gh; return; }
  one.mode = 'tap-or-pan';
});

cv.addEventListener('pointermove', (ev) => {
  const p = rel(ev);
  if (ev.pointerType === 'mouse' && !ptrs.size) {
    S.hover = true; S.mouseW = ren.s2w(p[0], p[1]);
    if (S.tool && S.tool.pointTool) { setCursorScreen(p[0], p[1]); requestDraw(); } else updateCoords();
    return;
  }
  const rec = ptrs.get(ev.pointerId);
  if (!rec) return;
  rec.p = p;
  if (ptrs.size >= 2 && gesture) {
    const [a, b] = [...ptrs.values()];
    const d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]);
    const m = [(a.p[0] + b.p[0]) / 2, (a.p[1] + b.p[1]) / 2];
    // restaurar vista inicial y aplicar zoom + desplazamiento
    ren.s = gesture.s0v; ren.rcx = gesture.rcx0v; ren.rcy = gesture.rcy0v;
    ren.zoomAt(gesture.m0[0], gesture.m0[1], d / Math.max(1, gesture.d0));
    ren.pan(m[0] - gesture.m0[0], m[1] - gesture.m0[1]);
    requestDraw();
    return;
  }
  if (!one || one.id !== ev.pointerId) return;
  const dx = p[0] - one.last[0], dy = p[1] - one.last[1];
  if (!one.moved && Math.hypot(p[0] - one.start[0], p[1] - one.start[1]) > (one.mouse ? 3 : 8)) one.moved = true;
  one.last = p;
  switch (one.mode) {
    case 'pan':
    case 'tap-or-pan':
      if (!one.moved) return;
      if (one.mode === 'tap-or-pan') { one.mode = 'pan'; startPanGesture(); }
      ren.pan(dx, dy); requestDraw();
      break;
    case 'cursor': {
      if (!one.moved) return;
      const nx = Math.max(0, Math.min(ren.W, one.cur0[0] + (p[0] - one.start[0])));
      const ny = Math.max(0, Math.min(ren.H, one.cur0[1] + (p[1] - one.start[1])));
      setCursorScreen(nx, ny); requestDraw();
      break;
    }
    case 'mouse-point':
      if (one.moved && (ev.buttons & 1)) { if (one.mode !== 'pan') { one.mode = 'pan'; startPanGesture(); } }
      break;
    case 'win':
      S.winRect.x1 = p[0]; S.winRect.y1 = p[1]; requestDraw();
      break;
    case 'grip':
      if (one.moved) { one.mode = 'pan'; startPanGesture(); }
      break;
  }
});

function startPanGesture() {
  if (gesture) return;
  gesture = { kind: 'pan', s0: ren.s, rcx0: ren.rcx, rcy0: ren.rcy, useSnap: ren.lastMs > 22 };
  if (gesture.useSnap) takeSnapshot();
}
function endGesture() {
  if (!gesture) return;
  gesture = null;
  if (S.tool && S.tool.pointTool && S.curS) S.snap = findSnap(S.curS[0], S.curS[1]);
  requestDraw();
}

function pointerEnd(ev) {
  const rec = ptrs.get(ev.pointerId);
  ptrs.delete(ev.pointerId);
  if (!rec) return;
  if (ptrs.size >= 1) {
    if (gesture && gesture.kind === 'pinch') {
      // queda un dedo: continuar como desplazamiento sin saltos
      const [r] = [...ptrs.entries()];
      one = { id: r[0], start: r[1].p, last: r[1].p, moved: true, mode: 'pan' };
      gesture.kind = 'pan';
    }
    return;
  }
  const o = one; one = null;
  if (gesture) { endGesture(); if (!o || o.mode === 'pan') return; }
  if (!o || ev.type === 'pointercancel') { S.winRect = null; requestDraw(); return; }
  const p = rel(ev);
  switch (o.mode) {
    case 'tap-or-pan': {
      if (o.moved) break;
      const e = pick(p[0], p[1]);
      if (e) { const i = S.sel.indexOf(e); if (i >= 0) S.sel.splice(i, 1); else S.sel.push(e); }
      else S.sel = [];
      S.sel = S.sel.slice();
      updateSelUI(); requestDraw();
      break;
    }
    case 'grip':
      if (!o.moved) startTool('stretch', { ...o.grip, at: [o.grip.g.x, o.grip.g.y] });
      break;
    case 'cursor':
      if (!o.moved) {
        // toque: si cae sobre la cruz se coloca el punto; si no, la cruz salta ahí
        const cs = S.curS;
        if (cs && Math.hypot(cs[0] - p[0], cs[1] - p[1]) < 30) placePoint(effPoint());
        else setCursorScreen(p[0], p[1]);
        requestDraw();
      }
      break;
    case 'mouse-point':
      if (!o.moved) { setCursorScreen(p[0], p[1]); placePoint(effPoint()); }
      break;
    case 'win': {
      const r = S.winRect; S.winRect = null;
      if (r && Math.hypot(r.x1 - r.x0, r.y1 - r.y0) > 10) {
        const found = windowSelect(r);
        const set = new Set(S.sel);
        for (const e of found) set.add(e);
        S.sel = [...set];
        toast(found.length + ' objeto(s) seleccionado(s)');
      }
      updateSelUI(); requestDraw();
      break;
    }
  }
}
cv.addEventListener('pointerup', pointerEnd);
cv.addEventListener('pointercancel', pointerEnd);
cv.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !ptrs.size) { S.hover = false; updateCoords(); } });
cv.addEventListener('contextmenu', (ev) => ev.preventDefault());
cv.addEventListener('wheel', (ev) => {
  if (!S.doc) return;
  ev.preventDefault();
  const p = rel(ev);
  ren.zoomAt(p[0], p[1], Math.pow(1.0018, -ev.deltaY * (ev.deltaMode === 1 ? 30 : 1)));
  if (S.tool && S.tool.pointTool && S.cur) { const [sx, sy] = ren.w2s(S.cur[0], S.cur[1]); S.curS = [sx, sy]; }
  requestDraw();
}, { passive: false });

window.addEventListener('keydown', (ev) => {
  if (ev.target.matches('input,textarea,select')) {
    if (ev.target.id === 'cmdIn' && ev.key === 'Enter') submitCmd();
    if (ev.target.id === 'cmdIn' && ev.key === 'Escape') cancelTool();
    return;
  }
  if (!S.doc) return;
  if (ev.key === 'Escape') { if (S.tool && S.tool.id !== 'select') cancelTool(); else { S.sel = []; updateSelUI(); requestDraw(); } }
  else if (ev.key === 'Delete' || ev.key === 'Backspace') deleteSel();
  else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); ev.shiftKey ? doRedo() : doUndo(); }
  else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); doRedo(); }
  else if (ev.key === 'Enter') finishTool();
  else if (ev.key === 'F8') toggleOrtho();
  else if (ev.key === 'F3') toggleSnap();
  else if (/^[0-9@\-.]$/.test(ev.key) && S.tool && S.tool.input) { $('cmdIn').focus(); }
});

function submitCmd() {
  const inp = $('cmdIn');
  const s = inp.value;
  if (!s.trim()) { finishTool(); return; }
  const t = S.tool;
  if (t && t.onInput && t.onInput(s)) { inp.value = ''; setPrompt(); requestDraw(); }
  else toast('No entendí el valor. Ejemplos: 5 · 10,20 · @3,4 · 8<45');
}
$('bDone').onclick = () => { if ($('cmdIn').value.trim()) submitCmd(); else finishTool(); };
$('bCancel').onclick = () => cancelTool();
$('bPlace').onclick = () => { if (S.tool && S.tool.pointTool) placePoint(effPoint()); };

// ---------------- botones laterales ----------------
function toggleSnap() { S.snapOn = !S.snapOn; $('bSnap').classList.toggle('on', S.snapOn); toast(S.snapOn ? 'Referencia a objetos: activada' : 'Referencia a objetos: desactivada', 1400); if (S.curS) setCursorScreen(...S.curS); requestDraw(); }
function toggleOrtho() { S.orthoOn = !S.orthoOn; $('bOrtho').classList.toggle('on', S.orthoOn); toast(S.orthoOn ? 'Ortogonal: activado' : 'Ortogonal: desactivado', 1400); requestDraw(); }
$('bSnap').onclick = toggleSnap;
$('bOrtho').onclick = toggleOrtho;
$('bFit').onclick = () => { ren.zoomExtents(); if (S.cur) { const [sx, sy] = ren.w2s(S.cur[0], S.cur[1]); S.curS = [sx, sy]; } requestDraw(); };
$('bLayers').onclick = () => openSheet('shLayers');
$('bUndo').onclick = doUndo;
$('bRedo').onclick = doRedo;
$('bMenu').onclick = () => { renderMenu(); openSheet('shMenu'); };
$('bSave').onclick = () => saveDxf();

// ---------------- hojas ----------------
let openSheetId = null;
function openSheet(id) {
  if (openSheetId) closeSheet(true);
  if (id === 'shLayers') renderLayers();
  $(id).classList.add('show'); $('scrim').classList.add('show');
  openSheetId = id;
  pushUI('sheet', () => closeSheet(true, true));
}
function closeSheet(silent, fromPop) {
  if (!openSheetId) return;
  $(openSheetId).classList.remove('show'); $('scrim').classList.remove('show');
  openSheetId = null;
  if (!fromPop) popUI('sheet');
}
$('scrim').onclick = () => closeSheet();
document.querySelectorAll('.sheet .x').forEach((b) => { b.innerHTML = icon('close'); b.onclick = () => closeSheet(); });

// ---------------- capas ----------------
function layerColorCss(L) { return L.rgb != null ? hexc(L.rgb) : (L.aci === 7 ? '#ffffff' : hexc(ACI[L.aci] ?? 0xffffff)); }
function renderLayers() {
  const d = S.doc;
  if (!d) return;
  const counts = {};
  for (const e of d.ents) counts[e.ly] = (counts[e.ly] || 0) + 1;
  const names = d.layerOrder.slice().sort((a, b) => (a === '0' ? -1 : b === '0' ? 1 : a.localeCompare(b, 'es', { numeric: true })));
  $('layersBd').innerHTML = `<div class="row" style="gap:8px"><button class="btn ghost" data-all="on">Mostrar todas</button><button class="btn ghost" data-all="off">Ocultar otras</button></div>` +
    names.map((n) => {
      const L = d.layers[n];
      const vis = L.on && !L.frozen;
      return `<div class="row lay ${n === d.curLayer ? 'cur' : ''} ${vis ? '' : 'off'}" data-l="${esc(n)}">
        <button class="ib" data-a="vis" aria-label="Visible">${icon(vis ? 'eye' : 'eyeoff')}</button>
        <button class="dot" data-a="col" style="background:${layerColorCss(L)}" aria-label="Color"></button>
        <button class="nm" data-a="cur" style="text-align:left">${esc(n)}<span class="tag">${counts[n] || 0}</span>${n === d.curLayer ? '<span class="tag" style="color:#8cc4ff">actual</span>' : ''}</button>
        <button class="ib" data-a="lock" aria-label="Bloquear">${icon(L.locked ? 'lock' : 'unlock')}</button>
      </div>`;
    }).join('') + '<p class="hint">Toca el nombre para hacerla capa actual (lo que dibujes irá ahí). La capa bloqueada no se puede seleccionar ni editar.</p>';
}
$('layersBd').addEventListener('click', async (ev) => {
  const d = S.doc;
  const all = ev.target.closest('[data-all]');
  if (all) {
    pushUndo();
    for (const n of d.layerOrder) { const L = d.layers[n]; if (all.dataset.all === 'on') { L.on = true; L.frozen = false; } else if (n !== d.curLayer) L.on = false; }
    changed(); renderLayers(); return;
  }
  const b = ev.target.closest('[data-a]');
  const row = ev.target.closest('[data-l]');
  if (!b || !row) return;
  const n = row.dataset.l, L = d.layers[n];
  const a = b.dataset.a;
  if (a === 'vis') {
    if (n === d.curLayer && L.on && !L.frozen) { toast('No puedes ocultar la capa actual'); return; }
    pushUndo(); const v = !(L.on && !L.frozen); L.on = v; if (v) L.frozen = false;
    S.sel = S.sel.filter((e) => layerOk(e)); changed();
  } else if (a === 'lock') { pushUndo(); L.locked = !L.locked; S.sel = S.sel.filter((e) => layerOk(e, true)); changed(false); }
  else if (a === 'cur') { pushUndo(); d.curLayer = n; L.on = true; L.frozen = false; changed(); }
  else if (a === 'col') {
    const c = await pickColor(L.aci, false);
    if (c == null) return;
    pushUndo(); L.aci = c; L.rgb = null; changed();
  }
  renderLayers();
});
$('bNewLayer').innerHTML = icon('plus', 18) + 'Nueva';
$('bNewLayer').onclick = async () => {
  const r = await ask('Nueva capa', [{ id: 'n', label: 'Nombre', type: 'text', value: '' }], 'Crear');
  if (!r) return;
  const n = r.n.trim().replace(/[<>/\\":;?*|=`]/g, '_');
  if (!n) return;
  const d = S.doc;
  if (d.layers[n]) { toast('Ya existe esa capa'); return; }
  pushUndo();
  const used = new Set(Object.values(d.layers).map((l) => l.aci));
  const aci = [1, 2, 3, 4, 5, 6, 30, 40, 140, 200, 7].find((c) => !used.has(c)) || 7;
  d.layers[n] = { name: n, aci, rgb: null, lt: 'CONTINUOUS', on: true, frozen: false, locked: false };
  d.layerOrder.push(n); d.curLayer = n;
  changed(); renderLayers();
};

// ---------------- selector de color ----------------
function pickColor(current, allowBy = true) {
  return new Promise((res) => {
    const std = [1, 2, 3, 4, 5, 6, 7, 8, 9, 30, 40, 130, 150, 200, 250, 252, 254];
    const sw = (c) => `<button data-c="${c}" class="${c === current ? 'sel' : ''}" style="background:${c === 7 ? 'linear-gradient(135deg,#fff 50%,#000 50%)' : hexc(ACI[c])}" title="${c}"></button>`;
    let full = '';
    for (let c = 10; c <= 249; c++) full += `<button data-c="${c}" style="background:${hexc(ACI[c])}" title="${c}"></button>`;
    dlgOpen(`<h3>Color</h3>
      <div class="pal">${allowBy ? `<button class="bl ${current === 256 ? 'sel' : ''}" data-c="256">PorCapa</button><button class="bl ${current === 0 ? 'sel' : ''}" data-c="0">PorBloque</button>` : ''}${std.map(sw).join('')}</div>
      <div class="palfull">${full}</div>
      <div class="bt"><button class="btn" data-x>Cancelar</button></div>`, (box, close) => {
      box.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-c]');
        if (b) { close(); res(+b.dataset.c); }
        else if (ev.target.closest('[data-x]')) { close(); res(null); }
      });
    }, () => res(null));
  });
}

// ---------------- diálogos ----------------
let dlgClose = null;
function dlgOpen(html, bind, onDismiss) {
  const box = $('dlgBox');
  box.innerHTML = html;
  $('dlg').classList.add('show');
  let closed = false;
  const close = (fromPop) => { if (closed) return; closed = true; $('dlg').classList.remove('show'); dlgClose = null; if (!fromPop) popUI('dlg'); };
  dlgClose = () => { close(); onDismiss && onDismiss(); };
  pushUI('dlg', () => { close(true); onDismiss && onDismiss(); });
  bind(box, () => close());
}
$('dlg').addEventListener('click', (ev) => { if (ev.target.id === 'dlg' && dlgClose) dlgClose(); });

function ask(title, fields, okLabel = 'Aceptar') {
  return new Promise((res) => {
    const html = `<h3>${esc(title)}</h3>` + fields.map((f) => `<div class="fld"><label>${esc(f.label)}</label>${f.type === 'textarea'
      ? `<textarea id="f_${f.id}">${esc(f.value)}</textarea>`
      : `<input id="f_${f.id}" type="${f.type === 'number' ? 'text' : f.type}" ${f.type === 'number' ? 'inputmode="decimal"' : ''} value="${esc(f.value)}">`}</div>`).join('') +
      `<div class="bt"><button class="btn" data-x>Cancelar</button><button class="btn pri" data-ok>${esc(okLabel)}</button></div>`;
    dlgOpen(html, (box, close) => {
      const first = box.querySelector('input,textarea');
      setTimeout(() => first && first.focus(), 60);
      const ok = () => { const r = {}; for (const f of fields) r[f.id] = box.querySelector('#f_' + f.id).value.replace(',', f.type === 'number' ? '.' : ','); close(); res(r); };
      box.querySelector('[data-ok]').onclick = ok;
      box.querySelector('[data-x]').onclick = () => { close(); res(null); };
      box.querySelectorAll('input').forEach((i) => i.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ok(); }));
    }, () => res(null));
  });
}
function alertDlg(title, html) {
  dlgOpen(`<h3>${esc(title)}</h3><div>${html}</div><div class="bt"><button class="btn pri" data-ok>Entendido</button></div>`, (box, close) => { box.querySelector('[data-ok]').onclick = () => close(); });
}

// ---------------- propiedades ----------------
const TNAME = { LINE: 'Línea', CIRCLE: 'Círculo', ARC: 'Arco', ELLIPSE: 'Elipse', PLINE: 'Polilínea', SPLINE: 'Spline', POINT: 'Punto', TEXT: 'Texto', MTEXT: 'Texto múltiple', INSERT: 'Bloque', HATCH: 'Sombreado', SOLID: 'Sólido 2D', LEADER: 'Directriz', MLEADER: 'Directriz múltiple', XLINE: 'Línea auxiliar', RAY: 'Rayo', ATTDEF: 'Definición de atributo' };
function entName(e) { if (e.t === 'INSERT') return e.dim ? 'Cota' : e.table ? 'Tabla' : 'Bloque'; return TNAME[e.t] || e.t; }

function openProps() {
  if (!S.sel.length) return;
  renderProps();
  openSheet('shProps');
}
function renderProps() {
  const sel = S.sel, d = S.doc;
  if (!sel.length) { closeSheet(); return; }
  const e = sel[0];
  const same = (k) => sel.every((x) => x[k] === e[k]);
  $('propsTitle').textContent = sel.length > 1 ? `${sel.length} objetos` : entName(e);
  const layerOpts = d.layerOrder.map((n) => `<option ${same('ly') && e.ly === n ? 'selected' : ''}>${esc(n)}</option>`).join('');
  const colorTxt = !same('c') ? 'Varios' : e.rgb != null ? hexc(e.rgb) : e.c === 256 ? 'PorCapa' : e.c === 0 ? 'PorBloque' : 'ACI ' + e.c;
  const colorCss = e.rgb != null ? hexc(e.rgb) : e.c === 256 ? layerColorCss(d.layers[e.ly] || { aci: 7 }) : e.c === 0 ? '#ccc' : hexc(ACI[e.c]);
  let h = `<div class="g2"><div class="fld"><label>Capa</label><select id="pLayer">${same('ly') ? '' : '<option selected disabled>Varias</option>'}${layerOpts}</select></div>
    <div class="fld"><label>Color</label><button class="btn ghost" id="pColor" style="width:100%;justify-content:flex-start"><span class="dot" style="background:${colorCss};width:20px;height:20px"></span>${colorTxt}</button></div></div>`;
  if (sel.length === 1) h += propsFor(e);
  else {
    const counts = {};
    for (const x of sel) counts[entName(x)] = (counts[entName(x)] || 0) + 1;
    h += `<div class="kv">${Object.entries(counts).map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>`;
    const texts = sel.filter((x) => x.t === 'TEXT' || x.t === 'MTEXT');
    if (texts.length === sel.length) h += `<div class="fld"><label>Altura de texto</label><input id="pH" inputmode="decimal" value="${same('h') ? fmtN(e.h, 4) : ''}" placeholder="varias"></div>`;
  }
  $('propsBd').innerHTML = h;
  bindProps();
}

function num(id) { const v = $(id)?.value?.replace(',', '.'); return v === '' || v == null ? NaN : +v; }

function propsFor(e) {
  const kv = (pairs) => `<div class="kv">${pairs.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>`;
  const inp = (id, label, val, mode = 'decimal') => `<div class="fld"><label>${label}</label><input id="${id}" inputmode="${mode}" value="${esc(val)}"></div>`;
  const u = unit();
  switch (e.t) {
    case 'LINE': {
      const L = Math.hypot(e.x2 - e.x1, e.y2 - e.y1), a = ((Math.atan2(e.y2 - e.y1, e.x2 - e.x1) * R2D) + 360) % 360;
      return kv([['Longitud', fmt(L) + ' ' + u], ['Ángulo', a.toFixed(3) + '°'], ['ΔX', fmt(e.x2 - e.x1)], ['ΔY', fmt(e.y2 - e.y1)]]) +
        `<div class="g2">${inp('pX1', 'Inicio X', fmt(e.x1))}${inp('pY1', 'Inicio Y', fmt(e.y1))}${inp('pX2', 'Fin X', fmt(e.x2))}${inp('pY2', 'Fin Y', fmt(e.y2))}</div>` +
        `<div class="g2">${inp('pLen', 'Longitud (desde el inicio)', fmtN(L))}${inp('pAng', 'Ángulo °', a.toFixed(3))}</div>`;
    }
    case 'CIRCLE':
      return kv([['Diámetro', fmt(e.r * 2)], ['Perímetro', fmt(2 * Math.PI * e.r)], ['Área', fmtN(Math.PI * e.r * e.r) + (u ? ' ' + u + '²' : '')]]) +
        `<div class="g2">${inp('pCX', 'Centro X', fmt(e.x))}${inp('pCY', 'Centro Y', fmt(e.y))}</div>${inp('pR', 'Radio', fmtN(e.r))}`;
    case 'ARC': {
      let sw = e.a2 - e.a1; while (sw <= 0) sw += Math.PI * 2;
      return kv([['Longitud de arco', fmt(e.r * sw)], ['Ángulo inicial', (e.a1 * R2D).toFixed(2) + '°'], ['Ángulo final', (e.a2 * R2D).toFixed(2) + '°'], ['Ángulo total', (sw * R2D).toFixed(2) + '°']]) +
        `<div class="g2">${inp('pCX', 'Centro X', fmt(e.x))}${inp('pCY', 'Centro Y', fmt(e.y))}</div>${inp('pR', 'Radio', fmtN(e.r))}`;
    }
    case 'PLINE': {
      const pts = plinePts(e);
      const P = polyLen(pts, false);
      const pairs = [['Vértices', e.v.length], ['Longitud', fmt(P) + ' ' + u]];
      if (e.closed) pairs.push(['Área', fmtN(Math.abs(polyArea(pts))) + (u ? ' ' + u + '²' : '')]);
      if (e.w) pairs.push(['Grosor', fmtN(e.w)]);
      return kv(pairs) + `<div class="row"><label style="flex:1">Cerrada</label><input type="checkbox" id="pClosed" ${e.closed ? 'checked' : ''} style="width:24px;height:24px"></div>` + inp('pW', 'Grosor global', fmtN(e.w || 0));
    }
    case 'TEXT': case 'MTEXT':
      return `<div class="fld"><label>Contenido</label><textarea id="pS">${esc(e.s)}</textarea></div>
        <div class="g2">${inp('pH', 'Altura', fmtN(e.h, 4))}${inp('pRot', 'Rotación °', fmtN((e.rot || 0) * R2D, 2))}</div>
        <div class="g2">${inp('pTX', 'X', fmt(e.x))}${inp('pTY', 'Y', fmt(e.y))}</div>` + (e.t === 'MTEXT' && /\\[A-Za-z]/.test(e.raw || '') ? '<p class="hint">Si cambias el contenido se pierde el formato especial (negritas, fuentes) de este texto.</p>' : '');
    case 'INSERT': {
      if (e.dim) return kv([['Medida', e.meas != null ? fmt(e.meas) : '—'], ['Bloque', esc(e.name)]]) + '<p class="hint">Las cotas se pueden mover, copiar, rotar o borrar. Al guardar se convierten en un bloque con el mismo aspecto.</p>';
      let h = kv([['Bloque', esc(e.name)], ['Escala X / Y', fmtN(e.sx, 4) + ' / ' + fmtN(e.sy, 4)], ['Rotación', fmtN(e.rot * R2D, 2) + '°']]);
      h += `<div class="g2">${inp('pIX', 'Inserción X', fmt(e.x))}${inp('pIY', 'Inserción Y', fmt(e.y))}</div><div class="g2">${inp('pIRot', 'Rotación °', fmtN(e.rot * R2D, 3))}${inp('pISc', 'Escala uniforme', e.sx === e.sy ? fmtN(e.sx, 4) : '')}</div>`;
      if (e.att && e.att.length) h += '<h4 style="margin:14px 0 4px">Atributos</h4>' + e.att.map((a, i) => `<div class="fld"><label>${esc(a.tag)}</label><input id="pAtt${i}" value="${esc(a.s)}" inputmode="text"></div>`).join('');
      return h;
    }
    case 'HATCH': {
      let A = 0;
      for (const l of e.loops) A += Math.abs(polyArea(plinePts({ v: l, closed: true })));
      return kv([['Patrón', esc(e.pat)], ['Escala', fmtN(e.pscale, 4)], ['Contornos', e.loops.length], ['Área aprox.', fmtN(A) + (u ? ' ' + u + '²' : '')]]);
    }
    case 'POINT': return `<div class="g2">${inp('pTX', 'X', fmt(e.x))}${inp('pTY', 'Y', fmt(e.y))}</div>`;
    case 'ELLIPSE': return kv([['Eje mayor', fmt(2 * Math.hypot(e.mx, e.my))], ['Relación', fmtN(e.ratio, 4)]]);
    default: return kv([['Tipo', entName(e)]]);
  }
}

function bindProps() {
  const sel = S.sel;
  const upd = (fn) => {
    const map = new Map();
    for (const e of S.sel) { const n = structuredClone(e); if (fn(n, e) !== false) map.set(e, n); }
    if (map.size) { replaceEnts(map); renderProps(); }
  };
  $('pLayer').onchange = (ev) => { const v = ev.target.value; upd((n) => { n.ly = v; }); };
  $('pColor').onclick = async () => { const c = await pickColor(sel[0].c, true); if (c == null) return; upd((n) => { n.c = c; delete n.rgb; }); };
  const on = (id, fn) => { const el = $(id); if (el) el.onchange = () => fn(el); };
  on('pX1', () => upd((n) => { const v = num('pX1'); if (isNaN(v)) return false; n.x1 = v; }));
  on('pY1', () => upd((n) => { const v = num('pY1'); if (isNaN(v)) return false; n.y1 = v; }));
  on('pX2', () => upd((n) => { const v = num('pX2'); if (isNaN(v)) return false; n.x2 = v; }));
  on('pY2', () => upd((n) => { const v = num('pY2'); if (isNaN(v)) return false; n.y2 = v; }));
  on('pLen', () => upd((n) => { const L = num('pLen'); if (!(L > 0)) return false; const a = Math.atan2(n.y2 - n.y1, n.x2 - n.x1); n.x2 = n.x1 + L * Math.cos(a); n.y2 = n.y1 + L * Math.sin(a); }));
  on('pAng', () => upd((n) => { const A = num('pAng'); if (isNaN(A)) return false; const L = Math.hypot(n.x2 - n.x1, n.y2 - n.y1); n.x2 = n.x1 + L * Math.cos(A * D2R); n.y2 = n.y1 + L * Math.sin(A * D2R); }));
  on('pCX', () => upd((n) => { const v = num('pCX'); if (isNaN(v)) return false; n.x = v; }));
  on('pCY', () => upd((n) => { const v = num('pCY'); if (isNaN(v)) return false; n.y = v; }));
  on('pR', () => upd((n) => { const v = num('pR'); if (!(v > 0)) return false; n.r = v; }));
  on('pClosed', (el) => upd((n) => { n.closed = el.checked; }));
  on('pW', () => upd((n) => { const v = num('pW'); if (!(v >= 0)) return false; n.w = v; }));
  on('pS', (el) => upd((n) => { n.s = el.value; if (n.t === 'MTEXT') { n.raw = plainToMtext(el.value); } else if (el.value.includes('\n')) { n.s = el.value.replace(/\n+/g, ' '); } }));
  on('pH', () => upd((n) => { const v = num('pH'); if (!(v > 0) || (n.t !== 'TEXT' && n.t !== 'MTEXT')) return false; if (n.t === 'MTEXT' && n.raw && /\\H/.test(n.raw)) { n.raw = n.raw.replace(/\\H[\d.]+x?;/g, ''); } n.h = v; S.textH = v; }));
  on('pRot', () => upd((n) => { const v = num('pRot'); if (isNaN(v)) return false; n.rot = v * D2R; if (n.t === 'TEXT' && (n.ha === 3 || n.ha === 5)) { n.ha = 0; n.va = 0; } }));
  on('pTX', () => upd((n) => { const v = num('pTX'); if (isNaN(v)) return false; const dx = v - n.x; n.x = v; if (n.x2 !== undefined) n.x2 += dx; }));
  on('pTY', () => upd((n) => { const v = num('pTY'); if (isNaN(v)) return false; const dy = v - n.y; n.y = v; if (n.y2 !== undefined) n.y2 += dy; }));
  on('pIX', () => upd((n, o) => { const v = num('pIX'); if (isNaN(v)) return false; Object.assign(n, transformEnt(o, mTranslate(v - o.x, 0))); }));
  on('pIY', () => upd((n, o) => { const v = num('pIY'); if (isNaN(v)) return false; Object.assign(n, transformEnt(o, mTranslate(0, v - o.y))); }));
  on('pIRot', () => upd((n, o) => { const v = num('pIRot'); if (isNaN(v)) return false; Object.assign(n, transformEnt(o, mRotateAbout(o.x, o.y, v * D2R - o.rot))); }));
  on('pISc', () => upd((n, o) => { const v = num('pISc'); if (!(v > 0)) return false; if (o.sx !== o.sy) { n.sx = v; n.sy = v; return; } Object.assign(n, transformEnt(o, mScaleAbout(o.x, o.y, v / o.sx))); }));
  (S.sel[0].att || []).forEach((a, i) => on('pAtt' + i, (el) => upd((n) => { n.att[i].s = el.value; })));
}

// ---------------- menú ----------------
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('wInstall').style.display = ''; });
function renderMenu() {
  const items = [
    ['open', 'Abrir DWG / DXF', 'Desde tu celular, Drive o descargas', 'open'],
    ['new', 'Nuevo dibujo', 'Empieza en blanco', 'file'],
    ['save', 'Guardar como DXF', 'Se descarga; AutoCAD lo abre directo', 'save'],
    ['png', 'Exportar imagen (PNG)', 'Lo que ves en pantalla, en alta resolución', 'image'],
    ['bg', ren.dark ? 'Fondo claro' : 'Fondo oscuro', 'Cambiar color de fondo', 'moon'],
    ['help', 'Ayuda rápida', 'Gestos y comandos', 'help'],
  ];
  if (installEvt) items.push(['install', 'Instalar en el celular', 'Como app, funciona sin internet', 'install']);
  $('menuBd').innerHTML = items.map(([id, t, s, ic]) => `<button class="mi" data-m="${id}">${icon(ic)}<div>${t}<small>${s}</small></div></button>`).join('') +
    (S.doc ? `<p class="hint">${esc(S.doc.name)} · ${S.doc.ents.length.toLocaleString('es')} objetos · ${Object.keys(S.doc.blocks).length} bloques · ${S.doc.layerOrder.length} capas${S.doc.srcType ? ' · origen ' + S.doc.srcType : ''}</p>` : '');
}
$('menuBd').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-m]');
  if (!b) return;
  const m = b.dataset.m;
  closeSheet();
  if (m === 'open') pickFile();
  else if (m === 'new') newDrawing();
  else if (m === 'save') saveDxf();
  else if (m === 'png') exportPng();
  else if (m === 'bg') { ren.dark = !ren.dark; try { localStorage.setItem('leocat.dark', ren.dark ? '1' : '0'); } catch (_) { /* nada */ } ren.rebuild(); requestDraw(); }
  else if (m === 'help') showHelp();
  else if (m === 'install') doInstall();
});

function showHelp() {
  alertDlg('Ayuda rápida', `<div style="font-size:14px;line-height:1.5">
  <p><b>Ver:</b> un dedo arrastra la vista, dos dedos hacen zoom. ${icon('fit', 16)} ajusta todo el dibujo.</p>
  <p><b>Seleccionar:</b> toca un objeto (vuelve a tocarlo para quitarlo). <b>Ventana</b> selecciona varios arrastrando. Los cuadritos azules (pinzamientos) se tocan para estirar o mover.</p>
  <p><b>Dibujar con el dedo:</b> arrastra en cualquier parte y la <b>cruz</b> se mueve sin que tu dedo la tape. Toca la cruz (o el botón <b>Colocar punto</b>) para fijar el punto. Un toque en otro lugar lleva la cruz ahí.</p>
  <p><b>Valores exactos</b> en la caja de texto: <code>5</code> (largo en la dirección de la cruz), <code>10,20</code> (absoluto), <code>@3,4</code> (relativo), <code>8&lt;45</code> (largo y ángulo). En polilínea, <code>C</code> cierra y <code>U</code> quita el último vértice.</p>
  <p>${icon('magnet', 16)} Referencia a objetos: extremo, medio, centro, intersección. ${icon('ortho', 16)} Ortogonal: solo horizontal/vertical.</p>
  <p><b>Guardar:</b> se descarga un DXF. AutoCAD lo abre y desde ahí puedes "Guardar como" DWG. El dibujo se autoguarda en el celular por si cierras la app.</p></div>`);
}
async function doInstall() { if (!installEvt) return; installEvt.prompt(); try { await installEvt.userChoice; } catch (_) { /* nada */ } installEvt = null; $('wInstall').style.display = 'none'; }

// ---------------- guardar / exportar ----------------
function baseName() { return (S.doc?.name || 'dibujo').replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_') || 'dibujo'; }
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
async function saveDxf() {
  if (!S.doc) return;
  if (S.tool && S.tool.id !== 'select') cancelTool();
  loading(true, 'Generando DXF…');
  try {
    const { exportDxf } = await import('./dxfexport.js');
    await new Promise((r) => setTimeout(r, 20));
    const { text, warnings } = exportDxf(S.doc);
    const name = baseName() + '.dxf';
    const blob = new Blob([text], { type: 'application/dxf' });
    download(blob, name);
    S.dirty = false; updateTitle(); autosaveNow();
    toast(`Guardado ${name} en Descargas` + (warnings ? ` · ${warnings}` : ''), 4500);
  } catch (e) {
    console.error(e);
    alertDlg('No se pudo guardar', esc(e.message || e));
  } finally { loading(false); }
}
async function exportPng() {
  if (!S.doc) return;
  const k = 2;
  const off = document.createElement('canvas');
  off.style.width = ren.W + 'px'; off.style.height = ren.H + 'px';
  const r2 = new Renderer(off);
  r2.dpr = Math.min(4, (window.devicePixelRatio || 1) * k);
  off.width = Math.round(ren.W * r2.dpr); off.height = Math.round(ren.H * r2.dpr);
  Object.defineProperty(r2, 'W', { get: () => ren.W }); Object.defineProperty(r2, 'H', { get: () => ren.H });
  r2.dark = ren.dark; r2.doc = S.doc; r2.O = ren.O; r2.s = ren.s; r2.rcx = ren.rcx; r2.rcy = ren.rcy;
  r2.rebuild(); r2.draw(null);
  off.toBlob(async (blob) => {
    const name = baseName() + '.png';
    const file = new File([blob], name, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    download(blob, name); toast('Imagen guardada en Descargas');
  }, 'image/png');
}

// ---------------- inicio ----------------
function pickFile() { warmEngine(); $('file').value = ''; $('file').click(); }
$('file').onchange = (ev) => { const f = ev.target.files && ev.target.files[0]; if (f) openFile(f); };
function newDrawing() {
  const d = newDoc('Nuevo dibujo.dxf');
  setDoc(d, false);
  ren.O = { x: 0, y: 0 }; ren.s = Math.min(ren.W, ren.H) / 30; ren.rcx = 12; ren.rcy = 10;
  requestDraw();
  toast('Dibujo nuevo en metros. Elige una herramienta abajo.');
}
$('wOpen').innerHTML = icon('open') + 'Abrir DWG / DXF';
$('wNew').innerHTML = icon('file') + 'Nuevo dibujo';
$('wInstall').innerHTML = icon('install') + 'Instalar app';
$('wOpen').onclick = pickFile;
$('wNew').onclick = newDrawing;
$('wInstall').onclick = doInstall;
$('bMenu').innerHTML = icon('menu');
$('bUndo').innerHTML = icon('undo');
$('bRedo').innerHTML = icon('redo');
$('bSave').innerHTML = icon('save', 18) + '<span>Guardar</span>';
$('bFit').innerHTML = icon('fit');
$('bLayers').innerHTML = icon('layers');
$('bSnap').innerHTML = icon('magnet');
$('bOrtho').innerHTML = icon('ortho');
$('bPlace').innerHTML = icon('target') + 'Colocar punto';

// arrastrar y soltar (escritorio)
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f) openFile(f); });

new ResizeObserver(() => { ren.resize(); requestDraw(); }).observe(cv);

async function init() {
  try { ren.dark = localStorage.getItem('leocat.dark') !== '0'; } catch (_) { /* nada */ }
  S.tool = TOOLS.select(); S.tool.id = 'select';
  renderTools(); setPrompt();
  // archivo compartido desde otra app (Android)
  const params = new URLSearchParams(location.search);
  if (params.has('shared')) {
    history.replaceState(null, '', location.pathname);
    try {
      const c = await caches.open('leocat-share');
      const r = await c.match('shared-file');
      if (r) {
        const name = decodeURIComponent(r.headers.get('X-Name') || 'compartido.dwg');
        const buf = await r.arrayBuffer();
        await c.delete('shared-file');
        await openBuffer(buf, name);
        return;
      }
    } catch (e) { console.warn(e); }
  }
  try {
    const last = await idb.get('last');
    if (last && last.doc) {
      const b = $('wResume');
      b.style.display = '';
      b.innerHTML = icon('undo') + 'Continuar: ' + esc(last.doc.name).slice(0, 34);
      b.onclick = () => { setDoc(last.doc, false); S.dirty = !!last.dirty; updateTitle(); toast('Recuperado el último dibujo'); };
    }
  } catch (_) { /* nada */ }
}
// Chrome ignora entradas de historial creadas sin gesto del usuario: armar en el primer toque
document.addEventListener('pointerdown', armBack, { capture: true });
init();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW', e)); });
}
window.__leocat = window.__dwglite = { S, ren, openBuffer, setDoc };
