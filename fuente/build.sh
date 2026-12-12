#!/bin/sh
set -e
cd "$(dirname "$0")"
OUT=dist
rm -rf $OUT && mkdir -p $OUT/wasm $OUT/icons
ESB=./node_modules/.bin/esbuild
$ESB src/main.js --bundle --format=esm --splitting --outdir=$OUT --entry-names=app --chunk-names=chunks/[name]-[hash] --minify --target=chrome90 --legal-comments=none --log-level=warning
$ESB src/worker.js --bundle --format=esm --outfile=$OUT/worker.js --minify --target=chrome90 --platform=browser --external:'node:*' --legal-comments=none --log-level=warning
cp node_modules/@mlightcad/libredwg-web/wasm/libredwg-web.wasm $OUT/wasm/
cp index.html manifest.webmanifest $OUT/
cp icons/*.png $OUT/icons/
node scripts/mksw.mjs $OUT
ls -la $OUT $OUT/chunks
