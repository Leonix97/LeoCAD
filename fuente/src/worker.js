// Worker: lee DWG/DXF con LibreDWG (WebAssembly) y lo convierte al modelo ligero
import { LibreDwg, Dwg_File_Type } from '@mlightcad/libredwg-web';
import { importDb } from './model.js';

let libPromise = null;
function getLib() {
  if (!libPromise) {
    const base = new URL('./wasm/', self.location.href).href.replace(/\/$/, '');
    libPromise = LibreDwg.create(base);
  }
  return libPromise;
}

self.onmessage = async (ev) => {
  const { id, cmd, buf, name } = ev.data || {};
  if (cmd === 'warm') { try { await getLib(); self.postMessage({ id, ok: true }); } catch (e) { self.postMessage({ id, ok: false, error: String(e?.message || e) }); } return; }
  if (cmd !== 'open') return;
  try {
    self.postMessage({ id, progress: 'Cargando motor DWG…' });
    const lib = await getLib();
    const isDxf = /\.dxf$/i.test(name || '') || looksLikeDxf(buf);
    self.postMessage({ id, progress: 'Leyendo ' + (isDxf ? 'DXF' : 'DWG') + '…' });
    const ptr = lib.dwg_read_data(buf, isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
    if (!ptr) throw new Error('No se pudo leer el archivo (formato no reconocido o dañado).');
    let db;
    try {
      self.postMessage({ id, progress: 'Convirtiendo entidades…' });
      db = lib.convert(ptr);
    } finally {
      try { lib.dwg_free(ptr); } catch (_) { /* nada */ }
    }
    let version = '';
    try { version = db.header?.ACADVER || ''; } catch (_) { /* nada */ }
    const doc = importDb(db, name || 'dibujo.dwg');
    doc.srcVersion = version;
    doc.srcType = isDxf ? 'DXF' : 'DWG';
    self.postMessage({ id, ok: true, doc });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};

function looksLikeDxf(buf) {
  try {
    const head = new TextDecoder('latin1').decode(new Uint8Array(buf, 0, Math.min(256, buf.byteLength)));
    if (/^AC10\d\d/.test(head)) return false;
    return /^\s*0\s*\r?\n\s*SECTION/i.test(head) || /^\s*999/.test(head);
  } catch (_) { return false; }
}
