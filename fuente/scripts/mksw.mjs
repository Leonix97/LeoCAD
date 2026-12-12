// Genera sw.js con la lista de archivos a guardar para uso sin conexión
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
const out = process.argv[2];
const files = [];
(function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else files.push(path.relative(out, p).split(path.sep).join('/')); } })(out);
const list = files.filter((f) => f !== 'sw.js').sort();
const h = crypto.createHash('sha256');
for (const f of list) h.update(f).update(fs.readFileSync(path.join(out, f)));
const ver = h.digest('hex').slice(0, 10);
const tpl = fs.readFileSync(new URL('./sw.template.js', import.meta.url), 'utf8');
fs.writeFileSync(path.join(out, 'sw.js'), tpl.replace('__VERSION__', ver).replace('__FILES__', JSON.stringify(['./', ...list])));
console.log('sw.js versión', ver, '·', list.length, 'archivos');
