// Builds public/assets/ from the embedded model library in assets/.
//
// - Copies every .glb under the source models dir, preserving subfolder layout.
// - Meshopt-compresses each file with gltf-transform (incremental: skips
//   outputs newer than their source).
// - Copies the JSON manifests the generator reads at runtime.
// - Writes public/assets/index.json (category -> file list).
//
// Env override: set ASSETS_MODELS to point at a different models folder.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const SRC_MODELS =
  process.env.ASSETS_MODELS || path.resolve(repoRoot, 'assets', 'models');
const SRC_MANIFEST = path.resolve(SRC_MODELS, '..', 'manifest');
const OUT = path.join(repoRoot, 'public', 'assets');

if (!fs.existsSync(SRC_MODELS)) {
  console.error(`Source models not found at ${SRC_MODELS}`);
  console.error('Set ASSETS_MODELS to the folder containing the .glb files.');
  process.exit(1);
}

// Locate the gltf-transform CLI entry script shipped as a devDependency.
// Spawned via node directly — avoids the Windows .cmd shim spawn issues.
const cliEntry = path.resolve(
  repoRoot,
  'node_modules',
  '@gltf-transform',
  'cli',
  'bin',
  'cli.js'
);
if (!fs.existsSync(cliEntry)) {
  console.error('gltf-transform not installed — run `npm install` first.');
  process.exit(1);
}

function walkGlbs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkGlbs(p));
    else if (entry.name.toLowerCase().endsWith('.glb')) out.push(p);
  }
  return out.sort();
}

function optimize(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = spawnSync(
    process.execPath,
    [cliEntry, 'optimize', src, dest, '--compress', 'meshopt'],
    { encoding: 'utf8', windowsHide: true }
  );
  if (res.status !== 0) {
    console.error(
      `optimize failed: ${src}\n${res.stderr || res.stdout || res.error || 'unknown error'}`
    );
    process.exitCode = 1;
    return false;
  }
  return true;
}

console.log(`Source : ${SRC_MODELS}`);
console.log(`Output : ${OUT}`);

const glbs = walkGlbs(SRC_MODELS);
let copied = 0, skipped = 0, inBytes = 0, outBytes = 0;

for (const src of glbs) {
  const rel = path.relative(SRC_MODELS, src);
  const dest = path.join(OUT, rel);
  const srcSize = fs.statSync(src).size;
  inBytes += srcSize;
  if (fs.existsSync(dest)) {
    const destMtime = fs.statSync(dest).mtimeMs;
    const srcMtime = fs.statSync(src).mtimeMs;
    if (destMtime >= srcMtime) { skipped++; outBytes += fs.statSync(dest).size; continue; }
  }
  if (optimize(src, dest)) {
    copied++;
    outBytes += fs.statSync(dest).size;
    if ((copied + skipped) % 50 === 0) console.log(`  ${copied + skipped}/${glbs.length}`);
  }
}

// Manifests (the generator's theme/placement metadata).
const manifestOut = path.join(OUT, 'manifest');
fs.mkdirSync(manifestOut, { recursive: true });
let manifests = 0;
if (fs.existsSync(SRC_MANIFEST)) {
  for (const f of fs.readdirSync(SRC_MANIFEST)) {
    if (f.endsWith('.json')) {
      fs.copyFileSync(path.join(SRC_MANIFEST, f), path.join(manifestOut, f));
      manifests++;
    }
  }
}

// Index: flat category -> file names map (what src/assets.ts CategoryIndex
// expects). Names are relative to the category folder, no extension.
const categories = {};
for (const cat of fs.readdirSync(OUT, { withFileTypes: true })) {
  if (!cat.isDirectory() || cat.name === 'manifest') continue;
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.glb')) files.push(path.relative(path.join(OUT, cat.name), p).replace(/\\/g, '/').replace(/\.glb$/, ''));
    }
  })(path.join(OUT, cat.name));
  categories[cat.name] = files.sort();
}
fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(categories));

const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
console.log(`\nGLBs: ${glbs.length} (${copied} optimised, ${skipped} cached) — ${mb(inBytes)} -> ${mb(outBytes)}`);
console.log(`Manifests copied: ${manifests}`);
console.log(`Categories: ${Object.entries(categories).map(([k, v]) => `${k}:${v.length}`).join('  ')}`);
if (process.exitCode) process.exit(process.exitCode);