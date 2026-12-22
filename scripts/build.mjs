// Builds the extension.
//   npm run build     development build in extension/ (load it unpacked; it reloads itself after each build)
//   npm run package   release build: release/slop-lamp-<version>.zip, without any test or debug hooks
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const src = path.join(root, 'extension'), modules = path.join(root, 'node_modules');
const release = process.argv.includes('--release');
const { version } = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
const out = release ? path.join(root, 'release', 'slop-lamp') : src;

// The Video Seal detector is too big for git, so it lives in a GitHub release and is checked by hash.
const MODEL = {
  file: path.join(src, 'models', 'videoseal_detector.onnx'),
  url: 'https://github.com/zenandrei/slop-lamp/releases/download/model-v1/videoseal_detector.onnx',
  sha256: '588d4f94ccdc6d99d341d51a1eed378510ce41f49d8143759b919378045e87ca',
};
async function ensureModel() {
  const ok = () => fs.existsSync(MODEL.file) && createHash('sha256').update(fs.readFileSync(MODEL.file)).digest('hex') === MODEL.sha256;
  if (ok()) return;
  console.log('downloading the Video Seal model (134 MB)...');
  const res = await fetch(MODEL.url);
  if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(MODEL.file), { recursive: true });
  fs.writeFileSync(MODEL.file, Buffer.from(await res.arrayBuffer()));
  if (!ok()) { fs.rmSync(MODEL.file); throw new Error('the downloaded model has the wrong checksum'); }
}

await ensureModel();
if (release) {
  fs.rmSync(path.join(root, 'release'), { recursive: true, force: true });
  for (const f of ['manifest.json', 'popup.html', 'offscreen.html', 'icons', 'trust', 'models']) fs.cpSync(path.join(src, f), path.join(out, f), { recursive: true });
  for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(path.join(root, f), path.join(out, f));
}

const id = String(Date.now());
const common = {
  absWorkingDir: src, outdir: path.join(out, 'dist'), bundle: true, target: 'chrome121', logLevel: 'warning',
  define: { __BUILD__: JSON.stringify(release ? version : id), __DEV__: String(!release) }, minifySyntax: release, // drops dev-only branches
};
await Promise.all([
  build({ ...common, format: 'esm', entryPoints: ['src/background.js', 'src/offscreen.js', 'src/popup.js'] }),
  build({ ...common, format: 'iife', entryPoints: ['src/content.js', 'src/meta-main.js'] }), // content scripts can't be modules
]);

const vendor = path.join(out, 'vendor');
fs.rmSync(vendor, { recursive: true, force: true });
for (const [from, to] of [
  ['@contentauth/c2pa-web/dist/resources/c2pa_bg.wasm', 'c2pa_bg.wasm'],
  ['@contentauth/c2pa-web/dist/c2pa_worker.js', 'c2pa_worker.js'],
  // onnxruntime-web's WebGPU build loads the asyncify runtime, which also runs the CPU fallback
  ['onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm', 'ort/ort-wasm-simd-threaded.asyncify.wasm'],
  ['onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs', 'ort/ort-wasm-simd-threaded.asyncify.mjs'],
]) {
  fs.mkdirSync(path.dirname(path.join(vendor, to)), { recursive: true });
  fs.copyFileSync(path.join(modules, from), path.join(vendor, to));
}

if (release) {
  const zip = path.join(root, 'release', `slop-lamp-${version}.zip`);
  execFileSync('zip', ['-qr', zip, '.'], { cwd: out });
  console.log(`${path.relative(root, zip)}  ${(fs.statSync(zip).size / 1e6).toFixed(0)} MB`);
} else {
  fs.writeFileSync(path.join(src, 'build-id.txt'), `${id}\n`); // the unpacked extension reloads itself when this changes
  console.log(`built ${id}: load ${path.relative(process.cwd(), src) || '.'} as an unpacked extension`);
}
