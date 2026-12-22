// Offscreen analyzer: fetches media with the extension's host permissions (no CORS limits),
// then runs every check locally — C2PA (c2pa-web WASM), invisible-watermark (pure JS),
// and Meta Video Seal (onnxruntime-web WASM). Nothing leaves the machine.
import { createC2pa, Reader, Context } from '@contentauth/c2pa-web';
import * as ort from 'onnxruntime-web/webgpu'; // WebGPU, with the WASM CPU backend as fallback
import { decodeImwm } from '../../lib/imwm.js';
import { VS_SIZE, toTensorData, aggregate, scoreLogits } from '../../lib/videoseal.js';
import { summarize } from '../../lib/c2pa-summary.js';
import { verdict } from './verdict.js';

const url = (p) => chrome.runtime.getURL(p);
const MAX_IMAGE_BYTES = 60e6, MAX_VIDEO_BYTES = 150e6, MAX_IMWM_PIXELS = 24e6;

// ---------- lazy singletons ----------
let c2paP, ctxP, vsP;
// c2pa-web insists on an https: worker URL (it only reads .protocol, then .toString()); the
// extension serves the same file from chrome-extension://, which the extension CSP allows.
const workerSrc = { protocol: 'https:', toString: () => url('vendor/c2pa_worker.js') };
const c2pa = () => (c2paP ??= createC2pa({ wasmSrc: url('vendor/c2pa_bg.wasm'), workerSrc }));
const c2paContext = () => (ctxP ??= (async () => {
  const t = async (f) => (await fetch(url(`trust/${f}`))).text();
  const [anchors, legacy, allowed, cfg] = await Promise.all(['c2pa-trust-list.pem', 'legacy-anchors.pem', 'legacy-allowed.sb.pem', 'legacy-store.cfg'].map(t));
  return new Context({
    trust: { verifyTrustList: true, trustAnchors: `${anchors}\n${legacy}`, allowedList: allowed, trustConfig: cfg },
    verify: { verifyAfterReading: true, verifyTrust: true, remoteManifestFetch: false, ocspFetch: false },
  });
})());
// Video Seal on the GPU when available (~20 ms a frame on an M3 Pro), else on one CPU thread (~350 ms).
let vsBackend = 'none';
const videoSeal = () => (vsP ??= (async () => {
  ort.env.wasm.wasmPaths = url('vendor/ort/');
  ort.env.wasm.numThreads = 1; // offscreen documents aren't cross-origin isolated
  const model = url('models/videoseal_detector.onnx');
  if (navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)) {
    try {
      const s = await ort.InferenceSession.create(model, { executionProviders: ['webgpu'] });
      vsBackend = 'webgpu';
      return s;
    } catch (e) { console.warn('[Slop Lamp] WebGPU unavailable, using CPU:', e?.message || e); }
  }
  vsBackend = 'wasm';
  return ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
})());

async function vsLogits(pixels256 /* RGBA */) {
  const session = await videoSeal();
  const out = await session.run({ image: new ort.Tensor('float32', toTensorData(pixels256, 4), [1, 3, VS_SIZE, VS_SIZE]) });
  return Float32Array.from(out.preds.data);
}

// ---------- helpers ----------
const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', heic: 'image/heic', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
function sniffMime(bytes, fallbackUrl, headerType) {
  const b = bytes;
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return 'image/webp';
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (/avif|avis/.test(brand)) return 'image/avif';
    if (/heic|heix|mif1/.test(brand)) return 'image/heic';
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45) return 'video/webm';
  if (headerType && headerType !== 'application/octet-stream') return headerType.split(';')[0];
  const ext = (fallbackUrl.split(/[?#]/)[0].split('.').pop() || '').toLowerCase();
  return EXT_MIME[ext] || '';
}

// Cookies go along only to the page's own origin. Chrome treats requests from an extension as same-site,
// so without this a page could make us fetch other sites with your logins.
const ownOrigin = (src, page) => { try { return !!page && new URL(src).origin === page; } catch { return false; } };

// Every download has a deadline and a size limit, counted as it arrives: a stalled or endless response
// must not keep an item "Scanning" or fill the memory.
async function fetchMedia(src, maxBytes, page) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), maxBytes > MAX_IMAGE_BYTES ? 45000 : 20000);
  const get = (credentials, redirect) => fetch(src, { credentials, redirect, signal: ctl.signal });
  try {
    // with cookies, don't follow redirects: they may lead to another site
    const own = /^https?:/.test(src) && ownOrigin(src, page);
    const res = own ? await get('include', 'error').catch((e) => { if (e.name === 'AbortError') throw e; return get('omit', 'follow'); }) : await get('omit', 'follow');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tooLarge = (n) => new Error(`too large (over ${Math.round(n / 1e6)} MB)`);
    if (Number(res.headers.get('content-length') || 0) > maxBytes) { ctl.abort(); throw tooLarge(maxBytes); }
    const parts = [];
    let size = 0;
    for (const reader = res.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { ctl.abort(); throw tooLarge(maxBytes); }
      parts.push(value);
    }
    const blob = new Blob(parts);
    const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    return blob.slice(0, blob.size, sniffMime(head, src, res.headers.get('content-type')));
  } catch (e) {
    throw e?.name === 'AbortError' ? new Error('download timed out') : e;
  } finally {
    clearTimeout(timer);
  }
}

// Downloads run in parallel (up to 6) outside the one-at-a-time CPU queue: on CDNs like
// Instagram's a download takes seconds, and it shouldn't hold up checks that are ready.
let active = 0;
const waiting = [];
async function withSlot(fn) {
  if (active >= 6) await new Promise((r) => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}
async function download(src, maxBytes, page) {
  const t = performance.now();
  return { blob: await fetchMedia(src, maxBytes, page), ms: Math.round(performance.now() - t) };
}

async function readC2pa(blob) {
  let reader;
  try {
    reader = await Reader.fromBlob(await c2pa(), blob.type, blob, await c2paContext());
    if (!reader) return null;
    return summarize(await reader.manifestStore());
  } catch (e) {
    const m = String(e?.message || e);
    console.warn('c2pa', blob.type, m);
    // no manifest, or a format that can't hold one
    if (/ManifestNotFound|JumbfNotFound|not found|NotFound|unsupported|InvalidAsset/i.test(m)) return null;
    return { error: m.slice(0, 160) };
  } finally {
    await reader?.free?.();
  }
}

const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function pixels(source, w, h, tw = w, th = h) {
  const cv = new OffscreenCanvas(tw, th);
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, tw, th);
  return g.getImageData(0, 0, tw, th).data;
}

function imwmResult(source, w, h) {
  if (w * h > MAX_IMWM_PIXELS) return { skipped: 'image too large' }; // before reading any pixels
  const r = decodeImwm(pixels(source, w, h), w, h, 4, { heatmap: true });
  if (r.skipped) return { skipped: r.skipped };
  const out = { detected: r.detected, ...r.best };
  if (r.heatmap) out.heatmap = { rows: r.heatmap.rows, cols: r.heatmap.cols, cell: r.heatmap.cell, data: b64(r.heatmap.data) };
  return out;
}

function vsSummary(frames, times) {
  const a = aggregate(frames);
  // per-bit confidence for the 16x16 dot matrix (|avg logit| clipped to 0..1 over 0..12)
  const conf = [];
  for (let i = 1; i < frames[0].length; i++) {
    let s = 0;
    for (const f of frames) s += f[i];
    s /= frames.length;
    conf.push(+Math.max(-1, Math.min(1, s / 12)).toFixed(2));
  }
  return { ...a, bits: conf, times };
}

// ---------- analyzers ----------
// Two phases per item:
//   fast — fetch, C2PA, invisible-watermark: tens of ms, so stamps appear right away
//   deep — Meta Video Seal: ~350 ms per frame on one CPU thread, runs after every fast job
const timed = async (tm, k, fn) => { const t = performance.now(); try { return await fn(); } finally { tm[k] = Math.round(performance.now() - t); } };

// What the deep phase needs from the fast one, so it doesn't fetch or decode again.
const stash = new Map(); // page origin + url -> { px256?, blob? }
const stashKey = (page, src) => `${page || ''} ${src}`;
function keep(url, entry) {
  stash.delete(url); stash.set(url, entry);
  while (stash.size > 150) stash.delete(stash.keys().next().value);
  // videos keep their bytes: only the 3 most recent
  [...stash.values()].filter((e) => e.blob).slice(0, -3).forEach((e) => delete e.blob);
}

async function imageFast(src, page, pre) {
  const tm = {};
  const { blob, ms } = pre || await download(src, MAX_IMAGE_BYTES, page);
  tm.fetch = ms;
  const r = { url: src, kind: 'image', type: blob.type, bytes: blob.size, timings: tm };
  const [c2paRes, bitmap] = await Promise.all([timed(tm, 'c2pa', () => readC2pa(blob)), timed(tm, 'decode', () => createImageBitmap(blob).catch(() => null))]);
  r.c2pa = c2paRes?.error ? null : c2paRes;
  if (c2paRes?.error) r.c2paError = c2paRes.error;
  // a login page or a broken file: that's not a clean image
  if (!bitmap && !r.c2pa) throw new Error('not a readable image');
  let px256 = null;
  if (bitmap) {
    r.width = bitmap.width; r.height = bitmap.height;
    if (bitmap.width >= 64 && bitmap.height >= 64) {
      r.imwm = await timed(tm, 'imwm', () => imwmResult(bitmap, bitmap.width, bitmap.height));
      px256 = pixels(bitmap, bitmap.width, bitmap.height, VS_SIZE, VS_SIZE);
      r.deepPending = true;
    }
    bitmap.close();
  }
  r.verdict = verdict(r);
  keep(stashKey(page, src), { px256 });
  return r;
}

// The first pass's input for the second one. If it's gone, the file is read again, and it may have changed:
// then `again` replaces the first pass's findings, so one verdict never mixes two files.
async function stashed(what, src, page, pre, firstPass) {
  let e = stash.get(stashKey(page, src)), again = {};
  if (!e?.[what]) {
    if (src.startsWith('blob:') && !pre) throw new Error('bytes needed'); // only the page can read these
    const { c2pa, c2paError, imwm, width, height } = await firstPass(src, page, pre);
    again = { c2pa, c2paError, imwm, width, height };
    e = stash.get(stashKey(page, src));
  }
  return { e, again };
}

async function imageDeep(src, page, pre) {
  const { e, again } = await stashed('px256', src, page, pre, imageFast);
  if (!e?.px256) return { url: src, kind: 'image', deepPending: false };
  const tm = {};
  const videoseal = await timed(tm, 'videoseal', async () => vsSummary([await vsLogits(e.px256)], [0]));
  tm.backend = vsBackend;
  return { url: src, kind: 'image', ...again, videoseal, timings: tm, deepPending: false };
}

function seek(video, t) {
  return new Promise((res, rej) => {
    setTimeout(() => rej(new Error('video seek timed out')), 8000);
    const done = () => { video.removeEventListener('seeked', done); res(); };
    video.addEventListener('seeked', done);
    video.addEventListener('error', () => rej(new Error('video decode error')), { once: true });
    video.currentTime = t;
  });
}

async function withVideo(blob, fn) {
  const video = document.createElement('video');
  video.muted = true; video.preload = 'auto';
  const objUrl = URL.createObjectURL(blob);
  try {
    video.src = objUrl;
    await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error('cannot decode video')); setTimeout(() => rej(new Error('video load timed out')), 15000); });
    return await fn(video);
  } finally {
    video.removeAttribute('src'); video.load();
    URL.revokeObjectURL(objUrl);
  }
}

async function videoFast(src, page, pre) {
  const tm = {};
  const { blob, ms } = pre || await download(src, MAX_VIDEO_BYTES, page);
  tm.fetch = ms;
  const r = { url: src, kind: 'video', type: blob.type, bytes: blob.size, timings: tm };
  const c2paRes = await timed(tm, 'c2pa', () => readC2pa(blob));
  r.c2pa = c2paRes?.error ? null : c2paRes;
  if (c2paRes?.error) r.c2paError = c2paRes.error;
  await timed(tm, 'probe', () => withVideo(blob, (v) => { r.duration = v.duration; r.width = v.videoWidth; r.height = v.videoHeight; }).catch(() => {}));
  if (!r.width && !r.c2pa) throw new Error('not a readable video'); // the page samples it while it plays
  r.deepPending = !!r.width;
  r.verdict = verdict(r);
  keep(stashKey(page, src), { blob });
  return r;
}

async function videoDeep(src, page, pre) {
  const { e, again } = await stashed('blob', src, page, pre, videoFast);
  const tm = {}, t0 = performance.now();
  const out = await withVideo(e.blob, async (video) => {
    const d = video.duration, w = video.videoWidth, h = video.videoHeight;
    const N = 12;
    const times = Array.from({ length: N }, (_, i) => +(((i + 0.5) / N) * d).toFixed(2));
    const frames = [];
    let imwmBest = null;
    for (let i = 0; i < N; i++) {
      await drainFast(); // let new images get their stamps between frames
      await seek(video, times[i]);
      frames.push(await vsLogits(pixels(video, w, h, VS_SIZE, VS_SIZE)));
      if (i % 4 === 1) { // a few full-resolution frames for invisible-watermark
        const m = imwmResult(video, w, h);
        // each pattern has its own threshold, so compare how far a frame is above it
        const margin = (x) => (x?.accuracy == null ? -1 : x.accuracy - x.threshold);
        if (!imwmBest || margin(m) > margin(imwmBest)) imwmBest = m;
      }
    }
    if (imwmBest) delete imwmBest.heatmap;
    return { videoseal: vsSummary(frames, times), imwm: imwmBest ?? undefined };
  });
  tm.frames = Math.round(performance.now() - t0);
  tm.backend = vsBackend;
  return { url: src, kind: 'video', ...again, ...out, timings: tm, deepPending: false };
}

// Steady-state micro-benchmark, used by tests/bench.mjs.
async function bench() {
  const out = {};
  const t0 = performance.now(); await videoSeal(); out.vsLoadMs = Math.round(performance.now() - t0); out.backend = vsBackend;
  const px = new Uint8ClampedArray(VS_SIZE * VS_SIZE * 4).map(() => Math.random() * 255);
  await vsLogits(px); // warm-up
  const runs = [];
  for (let i = 0; i < 10; i++) { const t = performance.now(); await vsLogits(px); runs.push(performance.now() - t); }
  out.vsInferMs = runs.sort((a, b) => a - b).map(Math.round);
  for (const [w, h] of [[1024, 1024], [1920, 1080], [4000, 3000]]) {
    const big = new Uint8ClampedArray(w * h * 4).map((_, i) => (i * 2654435761) >>> 24);
    const t = performance.now(); decodeImwm(big, w, h, 4, { heatmap: true }); out[`imwm_${w}x${h}_ms`] = Math.round(performance.now() - t);
  }
  return out;
}

// Frames sampled live by the content script from a playing <video> (256x256 RGBA, base64).
async function analyzeFrame(msg) {
  const logits = await vsLogits(fromB64(msg.pixels));
  return { t: msg.t, ...scoreLogits(logits), signs: Array.from(logits.subarray(1), (v) => (v > 0 ? 1 : 0)).join('') };
}

// ---------- scheduler: one worker, fast jobs always first ----------
const fastQ = [], deepQ = [];
let running = false;
async function runJob(j) {
  j.started = performance.now();
  try { j.res(await j.fn()); } catch (e) { j.rej(e); }
}
async function drainFast() { while (fastQ.length) await runJob(fastQ.shift()); }
async function pump() {
  if (running) return;
  running = true;
  while (fastQ.length || deepQ.length) await runJob((fastQ.length ? fastQ : deepQ).shift());
  running = false;
}
function schedule(lane, fn, { front = false } = {}) {
  let job;
  const p = new Promise((res, rej) => { job = { fn, res, rej, queued: performance.now() }; });
  const q = lane === 'fast' ? fastQ : deepQ;
  front ? q.unshift(job) : q.push(job);
  pump();
  return p.then((r) => ({ ...r, ms: Math.round(performance.now() - job.started), queuedMs: Math.round(job.started - job.queued) }));
}

// Bytes read by the content script from a blob: URL
function fromMessage(b64Data) {
  const buf = fromB64(b64Data);
  return { blob: new Blob([buf], { type: sniffMime(buf, '', '') }), ms: 0 };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  const video = msg.kind === 'video';
  const p = msg.type === 'bench' ? schedule('deep', bench)
    : msg.type === 'frame' ? schedule('deep', () => analyzeFrame(msg), { front: true }) // live frames jump the deep line
    : msg.type === 'deep' ? schedule('deep', () => (video ? videoDeep : imageDeep)(msg.url, msg.page, msg.data && fromMessage(msg.data)))
    // a slot covers the download and the first look, so finished files don't pile up in memory
    : withSlot(async () => {
      const pre = msg.data ? fromMessage(msg.data) : await download(msg.url, video ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES, msg.page);
      return schedule('fast', () => (video ? videoFast(msg.url, msg.page, pre) : imageFast(msg.url, msg.page, pre)));
    });
  p.then(sendResponse, (e) => sendResponse({ url: msg.url, kind: msg.kind, error: String(e?.message || e) }));
  return true;
});
