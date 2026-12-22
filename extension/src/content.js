// Content script: finds images and videos, asks the analyzer about each, and draws the lamp's
// marks on top of the page (in a shadow root, positioned over each element).
import { CSS } from './overlay-css.js';
import { VS_SIZE, VS_THRESHOLD } from '../../lib/videoseal.js';
import { describeFailure } from '../../lib/c2pa-summary.js';
import { scanPlatformLabels, scanMetaData } from './platform-labels.js';
import { attachment, createLayers } from './layers.js';
import { verdict } from './verdict.js';

// One live instance per page. A newer build (extension update or dev self-reload) replaces the old one.
if (window.__slopLamp !== __BUILD__) {
  try { window.__slopLampStop?.(); } catch { /* old instance already gone */ }
  window.__slopLamp = __BUILD__;
  main();
}

function main() {
  const settings = { auto: true, showNone: false };
  const items = new Map(); // element -> item
  let nextId = 1;
  let openItem = null;

  // ---------- overlay root ----------
  // An instance from an older build may have left its overlay behind (it can live in another JS world).
  document.querySelectorAll('slop-lamp').forEach((e) => e.remove());
  const host = document.createElement('slop-lamp');
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<style>${CSS}</style><div class="root"></div>`;
  const root = shadow.querySelector('.root');
  document.documentElement.append(host);
  const layers = createLayers(root);
  if (__DEV__) host.setAttribute('data-build', __BUILD__); // dev builds: lets test tooling see which build runs

  // ---------- lifecycle: when the extension reloads, this script is orphaned and must clean up ----------
  const timers = [], cleanups = [];
  const every = (fn, ms) => { const id = setInterval(fn, ms); timers.push(id); return id; };
  const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); cleanups.push(() => target.removeEventListener(type, fn, opts)); };
  let stopped = false;
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  function stop() {
    if (stopped) return;
    stopped = true;
    timers.forEach(clearInterval);
    for (const it of items.values()) clearInterval(it.liveTimer);
    cleanups.forEach((f) => f());
    host.remove();
  }
  window.__slopLampStop = stop;
  const orphaned = (e) => /context invalidated|Receiving end does not exist/i.test(String(e?.message || e));
  // No answer at all (extension restarted, analyzer gone): give up. Each step has its own, shorter limits;
  // this one is long because a page full of videos can wait in line for a while.
  const DEADLINE = { analyze: 300000, deep: 300000, frame: 10000, tally: 5000 };
  async function send(msg) {
    if (!alive()) { stop(); throw new Error('stopped'); }
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('no answer from the analyzer')), DEADLINE[msg.type] || 30000); });
    try { return await Promise.race([chrome.runtime.sendMessage(msg), timeout]); }
    catch (e) { if (orphaned(e) && !alive()) stop(); throw e; }
    finally { clearTimeout(timer); }
  }

  const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- discovery ----------
  const io = new IntersectionObserver((entries) => {
    if (stopped) return;
    for (const en of entries) {
      const it = items.get(en.target);
      if (!it) continue;
      it.visible = en.isIntersecting;
      if (it.visible && it.state === 'idle' && settings.auto) analyze(it);
      if (it.visible && it.deep === 'waiting') deepCheck(it);
      place(it);
    }
  }, { rootMargin: '300px', scrollMargin: '300px' }); // scrollMargin: the same head start inside scrolling panels

  function srcOf(el) {
    if (el.tagName === 'IMG') return el.currentSrc || el.src;
    if (el.srcObject) return ''; // a live stream plays instead of any file address
    return el.currentSrc || el.src || el.querySelector('source')?.src || '';
  }

  function consider(el) {
    if (items.has(el) || !(el instanceof HTMLImageElement || el instanceof HTMLVideoElement)) return;
    const url = srcOf(el);
    const kind = el.tagName === 'IMG' ? 'image' : 'video';
    if (kind === 'image' && !/^(https?:|blob:|data:image\/)/.test(url)) return;
    if (kind === 'image' && /\.svg(\?|#|$)/i.test(url)) return;
    // gen: goes up when the element starts showing something else, so late answers about the old media are dropped
    const it = { id: nextId++, el, kind, url, stream: el.srcObject || null, gen: 0, state: 'idle', result: null, live: [], visible: false, deep: 'none' };
    items.set(el, it);
    io.observe(el);
  }

  function scan(node = document) {
    node.querySelectorAll?.('img, video').forEach(consider);
    if (node.tagName === 'IMG' || node.tagName === 'VIDEO') consider(node);
  }

  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      m.addedNodes.forEach((n) => n.nodeType === 1 && scan(n));
      if (m.type === 'attributes') setTimeout(() => sourceChanged(m.target), 60); // currentSrc updates a moment after src
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
  cleanups.push(() => { mo.disconnect(); io.disconnect(); });

  // Lazy images get their address late, and <picture> picks one on load.
  on(document, 'load', (e) => { if (e.target instanceof HTMLImageElement) sourceChanged(e.target); }, true);
  function sourceChanged(el) {
    if (stopped) return;
    const it = items.get(el);
    if (it) { swapped(it); wake(it); } else if (el.isConnected) scan(el.closest('video, picture') || el);
  }

  // The same element now shows other media (feeds and players recycle them).
  function swapped(it) {
    if (!stopped && it.el.isConnected && (srcOf(it.el) !== it.url || (it.el.srcObject || null) !== it.stream)) reset(it);
  }

  // On screen but not checked yet: it had to load or grow first.
  const wake = (it) => { if (it.visible && it.state === 'idle' && settings.auto) analyze(it); };

  // Posts that left the page: feeds remove them as you scroll. Moved elements come back within a moment.
  function prune() {
    let gone = false;
    for (const it of items.values()) {
      if (it.el.isConnected) { it.lostAt = 0; continue; }
      it.lostAt ||= performance.now();
      if (performance.now() - it.lostAt < 2000) continue;
      it.gen++;
      deferred.delete(it);
      clearInterval(it.liveTimer);
      if (openItem === it) closeCard();
      it.mark?.remove(); it.mark = null;
      io.unobserve(it.el);
      items.delete(it.el);
      gone = true;
    }
    if (gone) tally();
  }

  function reset(it) {
    it.gen++;
    it.mark?.remove(); it.mark = null;
    it.stream = it.el.srcObject || null; it.deepError = null; it.liveFails = 0;
    it.url = srcOf(it.el); it.state = 'idle'; it.result = null; it.live = []; it.deep = 'none';
    // the element now shows something else: drop everything known about the old media
    clearInterval(it.liveTimer); it.liveTimer = 0; it.liveDone = false; it.liveBlocked = false;
    it.fileError = null; it.platform = null; it.pixelsOnly = false; it.retried = false; it.asked = false; it.liveEnough = false; it.scanT = 0; it.attached = null; it.coveredAt = undefined;
    if (openItem === it) closeCard();
    deferred.delete(it);
    tally();
    wake(it);
  }

  // ---------- analysis ----------
  function bigEnough(it) {
    const r = it.el.getBoundingClientRect();
    if (r.width < 96 || r.height < 96) return false;
    // not loaded, blocked or broken images have no size yet; they get another look when they load
    if (it.kind === 'image' && it.el.naturalWidth * it.el.naturalHeight < 128 * 128) return false;
    return true;
  }

  // Background tabs wait: only the tab you're looking at uses the analyzer.
  const deferred = new Map(); // item -> what to do with it
  function whenShown(it, fn) {
    if (!document.hidden) return false;
    const gen = it.gen;
    deferred.set(it, () => { if (it.gen === gen && items.has(it.el)) fn(it); });
    return true;
  }
  on(document, 'visibilitychange', () => {
    if (document.hidden) return;
    const jobs = [...deferred.values()];
    deferred.clear();
    jobs.forEach((f) => f());
  });

  const MAX_IN_MEMORY = 40e6; // extension messages are capped at 64 MB, and base64 adds a third
  const toBase64 = (blob) => new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
  async function readInMemory(it) {
    const res = await fetch(it.url).catch(() => null);
    if (Number(res?.headers.get('content-length')) > MAX_IN_MEMORY) { res.body?.cancel(); throw new Error('too large'); }
    let blob = await res?.blob().catch(() => null);
    if (it.el.naturalWidth * it.el.naturalHeight > 24e6 && !blob) throw new Error('too large');
    if (!blob && it.kind === 'image' && it.el.naturalWidth) {
      // The page released the file after showing it. The pixels are still on screen, so the watermark
      // checks can run, but the Content Credentials went with the file.
      const cv = new OffscreenCanvas(it.el.naturalWidth, it.el.naturalHeight);
      cv.getContext('2d').drawImage(it.el, 0, 0);
      blob = await cv.convertToBlob({ type: 'image/png' });
      it.pixelsOnly = true;
    }
    return blob && blob.size && blob.size <= MAX_IN_MEMORY ? toBase64(blob) : null;
  }

  // `asked`: the person asked for this check, so it runs even for small or off-screen media
  // Reading a file here and passing it on holds it in memory a few times over, so only two at a time.
  let transfers = 0;
  const transferQueue = [];
  async function transfer(fn) {
    if (transfers >= 2) await new Promise((r) => transferQueue.push(r));
    transfers++;
    try { return await fn(); } finally { transfers--; transferQueue.shift()?.(); }
  }
  const sameOrigin = (u) => { try { return new URL(u).origin === location.origin; } catch { return false; } };

  async function analyze(it, asked = false) {
    if (whenShown(it, (x) => x.state === 'idle' && (asked || settings.auto) && analyze(x, asked))) return;
    if (!asked && !bigEnough(it)) return;
    if (it.state === 'pending') return;
    const gen = it.gen, t0 = performance.now();
    const stale = () => stopped || it.gen !== gen;
    const goLive = () => { it.state = 'live-only'; ensureMark(it); render(it); tally(); startLive(it); };
    it.asked ||= asked;
    const inMemory = it.url.startsWith('blob:');
    if (it.kind === 'video' && !inMemory && !/^https?:/.test(it.url)) return goLive();
    it.state = 'pending';
    it.t0 = t0;
    ensureMark(it); render(it);
    const ask = (data) => send({ type: 'analyze', url: it.url, kind: it.kind, data });
    // the file is read here, in the page's own context, and its bytes are sent along
    const askWithBytes = () => transfer(async () => {
      if (stale()) return null;
      const data = await readInMemory(it).catch(() => null);
      return data && !stale() ? ask(data) : null;
    });
    let res;
    try {
      if (inMemory) { // ChatGPT and other web apps: the file exists only in this tab
        res = await askWithBytes();
        if (!res && !stale() && it.kind === 'video') return goLive(); // a live stream, not a file
        res ||= { error: 'the page already discarded this file' };
      } else {
        res = await ask();
        // behind a login or a redirect on the page's own site: the page can still read it
        if (res?.error && sameOrigin(it.url) && !/too large|timed out/.test(res.error) && !stale()) res = (await askWithBytes()) || res;
      }
    } catch (e) { res = { error: String(e?.message || e) }; }
    if (stale()) return;
    if (res?.error && !it.retried && !/HTTP 4|too large|timed out|no answer|discarded/.test(res.error)) { // transient: try once more
      it.retried = true; it.state = 'idle';
      setTimeout(() => { if (!stale() && it.state === 'idle') analyze(it, asked); }, 1000);
      return;
    }
    if (res?.error && it.kind === 'video') { it.fileError = res.error; return goLive(); } // sample it instead
    it.result = res; it.state = res?.error ? 'error' : 'done';
    it.deep = res?.deepPending ? 'waiting' : 'none';
    render(it); tally();
    logLine(it, res, performance.now() - t0, 'first look');
    if (it.deep === 'waiting' && (it.visible || it.asked)) deepCheck(it);
  }

  // Video Seal: slower (~350 ms a frame without a GPU), so it runs after the fast checks and only for media on screen.
  async function deepCheck(it) {
    if (it.deep !== 'waiting') return;
    if (whenShown(it, deepCheck)) return;
    it.deep = 'running';
    render(it);
    const t0 = performance.now(), gen = it.gen;
    const stale = () => stopped || it.gen !== gen;
    let res;
    try {
      const ask = (data) => send({ type: 'deep', url: it.url, kind: it.kind, data });
      res = await ask();
      // the analyzer keeps files only briefly, and can't open this tab's in-memory ones itself
      if (res?.error === 'bytes needed' && !stale()) {
        res = await transfer(async () => { const data = await readInMemory(it).catch(() => null); return data && !stale() ? ask(data) : { error: 'the page already discarded this file' }; });
      }
    } catch (e) { res = { error: String(e?.message || e) }; }
    if (stale()) return;
    it.deep = 'done';
    if (res?.error) it.deepError = res.error;
    else {
      const { timings, ms, queuedMs, url: _u, kind: _k, ...rest } = res;
      const all = { ...it.result, ...rest, deepMs: ms, timings: { ...it.result?.timings, ...timings } };
      it.result = { ...all, verdict: verdict(all) };
    }
    render(it); tally();
    if (openItem === it) paintUV(it);
    logLine(it, res, performance.now() - t0, 'Video Seal');
  }

  // Development builds keep the last 60 results on the host element, where test tooling can read them.
  function logLine(it, res, total, phase) {
    if (!__DEV__) return;
    const name = it.url.startsWith('data:') ? 'data: URL' : it.url.split(/[?#]/)[0].split('/').pop().slice(-48);
    const log = JSON.parse(host.getAttribute('data-log') || '[]');
    log.push({ at: Math.round(performance.now()), phase, name, verdict: res?.error || it.result?.verdict?.title, total: Math.round(total), waited: res?.queuedMs, checked: res?.ms, timings: res?.timings });
    host.setAttribute('data-log', JSON.stringify(log.slice(-60)));
  }

  // ---------- live Video Seal on playing videos ----------
  // Only for streams that can't be downloaded. Takes a short sample while the video plays and stops as
  // soon as the answer is clear: 8 frames when they agree, at most 20 when they don't.
  const LIVE_MIN = 8, LIVE_MAX = 20, LIVE_ENOUGH = 4; // the last: enough to say anything at all about a clip that ended
  function liveSettled(live) {
    if (live.length >= LIVE_MAX) return true;
    if (live.length < LIVE_MIN) return false;
    const hits = live.filter((x) => x.meanAbs > VS_THRESHOLD).length;
    return hits === 0 || hits >= live.length * 0.75;
  }

  function startLive(it) {
    if (it.liveTimer || it.liveDone) return;
    const v = it.el, gen = it.gen;
    const finish = (enough) => { it.liveEnough = enough; clearInterval(it.liveTimer); it.liveTimer = 0; it.liveDone = true; render(it); tally(); };
    const cv = new OffscreenCanvas(VS_SIZE, VS_SIZE);
    const g = cv.getContext('2d', { willReadFrequently: true });
    let busy = false;
    it.liveTimer = setInterval(async () => {
      if (!busy && (v.ended || v.error)) return finish(!v.error && it.live.length >= LIVE_ENOUGH); // a short clip, seen to its end
      if (busy || v.paused || v.ended || v.readyState < 2 || !it.visible || document.hidden) return;
      busy = true;
      try {
        g.drawImage(v, 0, 0, VS_SIZE, VS_SIZE);
        const px = g.getImageData(0, 0, VS_SIZE, VS_SIZE).data; // throws if the video is cross-origin without CORS
        let s = ''; for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
        const t = v.currentTime;
        const r = await send({ type: 'frame', pixels: btoa(s), t });
        if (it.gen !== gen) return; // the player moved on to another video
        if (!r || r.error) throw new Error(r?.error || 'no answer');
        it.live.push({ t, meanAbs: r.meanAbs });
        if (liveSettled(it.live)) finish(true); else { render(it); tally(); }
      } catch (e) {
        if (stopped || it.gen !== gen) return;
        if (e?.name === 'SecurityError') { it.liveBlocked = true; finish(false); }
        else if ((it.liveFails = (it.liveFails || 0) + 1) >= 5) { it.deepError = String(e?.message || e); finish(false); }
      } finally { busy = false; }
    }, 1000); // one frame a second, so the sample covers more than one shot
  }

  // A verdict for the item, upgraded by live frames if they show a watermark.
  function currentVerdict(it) {
    const v0 = baseVerdict(it);
    // A platform's own AI label (Instagram "AI content", TikTok "AI-generated", ...) beats "nothing found":
    // the platform read the signals at upload, before it re-encoded the file and stripped them.
    if (it.platform?.tone === 'signed') { // e.g. LinkedIn's CR badge: credentials exist, AI use unknown
      if (['none', 'pending'].includes(v0.tone)) return { tone: 'signed', title: 'Has Content Credentials', sub: `${it.platform.source} shows a CR badge` };
    } else if (it.platform && ['none', 'pending', 'signed', 'claude'].includes(v0.tone)) {
      return { tone: 'ai', title: 'Labeled as AI', sub: `${it.platform.source}: “${it.platform.text}”` };
    }
    return v0;
  }

  function baseVerdict(it) {
    const v = it.result?.verdict;
    const live = it.live;
    if (live.length >= LIVE_ENOUGH) {
      const sorted = live.map((x) => x.meanAbs).sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      if (med > VS_THRESHOLD && (!v || v.tone === 'none')) return { tone: 'mark', title: 'Hidden watermark', sub: 'Meta Video Seal, seen while playing' };
    }
    if (it.state === 'pending') return { tone: 'pending', title: 'Scanning', sub: '' };
    if (it.state === 'live-only') {
      if (it.liveDone && it.liveEnough) return { tone: 'none', title: 'No signals found', sub: `In ${it.live.length} sampled frames` };
      if (it.liveDone) return { tone: 'none', title: "Couldn't check", sub: it.liveBlocked ? 'The site blocks reading this video' : it.deepError || 'Too little of it played', failed: true };
      return { tone: 'none', title: 'Watching frames', sub: 'This video can only be checked while it plays', open: true };
    }
    if (it.state === 'error') return { tone: 'none', title: "Couldn't check", sub: it.result?.error || '', failed: true };
    if (v?.tone === 'none' && it.result.c2paError) return { ...v, title: "Couldn't check", sub: "Its credentials couldn't be read", failed: true };
    if (v?.tone === 'none' && it.deepError) return { ...v, title: "Couldn't check fully", sub: "Video Seal didn't run", failed: true };
    if (v?.tone === 'none' && it.deep !== 'done' && it.deep !== 'none') return { ...v, title: 'Still checking', sub: 'Nothing found so far', open: true };
    return v || { tone: 'none', title: 'No signals found', sub: '' };
  }

  // ---------- marks ----------
  function ensureMark(it) {
    if (it.mark) return;
    const m = h('div', 'mark');
    m.innerHTML = `<div class="frame"></div><div class="uv"></div><div class="track"></div>
      <button class="stamp" type="button"><i class="dot"></i><span class="t"></span><span class="s"></span></button>`;
    m.querySelector('.stamp').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleOpen(it); });
    it.mark = m;
    m.hidden = true;
    root.append(m);
    place(it);
  }

  function render(it) {
    if (!it.mark) return;
    const v = currentVerdict(it);
    const m = it.mark;
    m.className = `mark tone-${v.tone}`;
    m.classList.toggle('pending', it.state === 'pending');
    m.classList.toggle('found', v.tone !== 'none' && v.tone !== 'pending');
    m.classList.toggle('show-none', v.tone === 'none' && settings.showNone);
    // the strength strip is for videos with a Video Seal hit (or an open card), never for images
    m.classList.toggle('sealed', it.kind === 'video' && (!!it.result?.videoseal?.detected || v.sub.includes('Video Seal')));
    m.classList.toggle('video', it.kind === 'video');
    m.classList.toggle('deep', it.deep === 'waiting' || it.deep === 'running');
    m.classList.toggle('open', openItem === it);
    // While checking, the stamp's spot shows a small "Scanning" chip; it becomes the verdict or disappears.
    // the chip shows for at most 8 s; a slow check keeps going quietly and still updates the verdict
    const busy = it.state === 'pending' || ((it.deep === 'waiting' || it.deep === 'running') && v.tone === 'none');
    if (busy && !it.scanT) { it.scanT = performance.now(); setTimeout(() => render(it), 8100); }
    if (!busy) it.scanT = 0;
    const scanning = busy && performance.now() - it.scanT < 8000;
    m.classList.toggle('scanning', scanning);
    m.querySelector('.t').textContent = scanning && !m.classList.contains('found') ? 'Scanning' : v.title;
    m.querySelector('.s').textContent = scanning && !m.classList.contains('found') ? '' : v.sub;
    m.querySelector('.stamp').setAttribute('aria-label', `${v.title}. ${v.sub}. Show evidence`);
    if (it.kind === 'video') drawTrack(it);
    if (openItem === it) renderCard(it);
    place(it);
  }

  // Something opaque sits on top of the media (a dialog, the next slide, a video over its poster).
  function covered(el, v) {
    const cx = (Math.max(0, v.left) + Math.min(innerWidth, v.right)) / 2, cy = (Math.max(0, v.top) + Math.min(innerHeight, v.bottom)) / 2;
    const stack = document.elementsFromPoint(cx, cy);
    const at = stack.indexOf(el);
    if (at < 0) return false; // off screen or ignores the pointer: can't tell
    return stack.slice(0, at).some((e) => {
      if (e === host || e.contains(el)) return false;
      const b = e.getBoundingClientRect();
      if (b.width * b.height < 0.8 * (v.right - v.left) * (v.bottom - v.top)) return false;
      if (e.tagName === 'IMG' || e.tagName === 'VIDEO') return e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      const alpha = getComputedStyle(e).backgroundColor.match(/rgba\(.*,\s*([\d.]+)\)/);
      const bg = getComputedStyle(e).backgroundColor;
      return alpha ? Number(alpha[1]) >= 0.5 : /^rgb\(/.test(bg);
    });
  }

  // The part of the media you can actually see, or null.
  function visibleRect(it, r) {
    const now = performance.now();
    if (!it.attached || now - it.attachedAt > 1000) { it.attached = attachment(it.el); it.attachedAt = now; }
    const v = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (const { a, x, y } of it.attached.crops) { // scrolling panels crop through their own layer
      const b = a.getBoundingClientRect();
      if (x) { v.left = Math.max(v.left, b.left); v.right = Math.min(v.right, b.right); }
      if (y) { v.top = Math.max(v.top, b.top); v.bottom = Math.min(v.bottom, b.bottom); }
    }
    if (v.right - v.left < 24 || v.bottom - v.top < 24) return null;
    if (openItem !== it) {
      if (!it.el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
      if (!(now - it.coveredAt < 500)) { it.covered = covered(it.el, v); it.coveredAt = now; }
      if (it.covered) return null;
    }
    return v;
  }

  function place(it) {
    const m = it.mark;
    if (!m) return;
    if (!it.visible) { m.hidden = true; return; } // before measuring anything: long pages have many of these
    const r = it.el.getBoundingClientRect();
    const v = r.width >= 2 && r.height >= 2 ? visibleRect(it, r) : null;
    m.hidden = !v;
    if (!v) return;
    // how much is cropped on each side; the frame, stamp, lamp and track stay inside what's visible
    m.style.setProperty('--ct', `${v.top - r.top}px`); m.style.setProperty('--cl', `${v.left - r.left}px`);
    m.style.setProperty('--cr', `${r.right - v.right}px`); m.style.setProperty('--cb', `${r.bottom - v.bottom}px`);
    layers.put(m, layers.layerFor(it.attached.scrollers), r.left, r.top);
    m.style.width = `${r.width}px`;
    m.style.height = `${r.height}px`;
    m.classList.toggle('small', v.right - v.left < 170 || v.bottom - v.top < 120);
  }

  function placeAll() {
    layers.refresh();
    for (const it of items.values()) if (it.mark) place(it);
  }
  let raf = 0, chaseUntil = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (stopped) return; placeAll(); if (performance.now() < chaseUntil) schedule(); });
  };
  // Scrolling moves the layers by itself; this only catches what else changes on the way (sticky media, new posts).
  on(window, 'scroll', schedule, { passive: true, capture: true });
  on(window, 'resize', () => { schedule(); if (openItem) placeCard(openItem); }, { passive: true });
  // Carousels and expanding panels move media without scrolling: keep up frame by frame while they do.
  const chase = (ms) => { chaseUntil = Math.max(chaseUntil, performance.now() + ms); schedule(); };
  const holdsMedia = (t) => { for (const it of items.values()) if (it.visible && it.mark && t instanceof Element && t.contains(it.el)) return true; return false; };
  on(document, 'transitionrun', (e) => { if (/transform|translate|left|top|width|height|margin|scale/.test(e.propertyName) && holdsMedia(e.target)) chase(700); }, { passive: true, capture: true });
  on(document, 'pointermove', (e) => { if (e.buttons) schedule(); }, { passive: true, capture: true });
  every(() => { if (!alive()) return stop(); for (const it of items.values()) { swapped(it); wake(it); } prune(); schedule(); }, 600); // catch layout shifts, and notice if we've been orphaned

  // ---------- seal track (videos) ----------
  function drawTrack(it) {
    const tr = it.mark.querySelector('.track');
    const d = it.el.duration || it.result?.duration || 0;
    if (!d) return;
    const bars = [];
    const add = (t, s, live) => {
      const hgt = Math.max(2, Math.min(16, (s / 8) * 16));
      bars.push(`<i class="${s > VS_THRESHOLD ? 'hit' : ''}${live ? ' live' : ''}" style="left:${(t / d) * 100}%;height:${hgt}px"></i>`);
    };
    const vs = it.result?.videoseal;
    vs?.times?.forEach((t, i) => add(t, vs.perFrame[i], false));
    it.live.forEach((x) => add(x.t, x.meanAbs, true));
    tr.innerHTML = bars.join('') + `<b style="left:${((it.el.currentTime || 0) / d) * 100}%"></b>`;
  }
  every(() => { for (const it of items.values()) if (it.kind === 'video' && it.mark && !it.el.paused) drawTrack(it); }, 250);

  // ---------- UV inspection + card ----------
  let card = null;
  const cardSpot = h('div', 'spot'); // positions the card, which animates its own transform
  function toggleOpen(it) {
    const was = openItem;
    closeCard();
    if (was === it) return;
    openItem = it;
    if (it.state === 'idle') analyze(it, true);
    paintUV(it);
    card = h('div', 'card');
    card.setAttribute('role', 'dialog');
    cardSpot.append(card);
    render(it); // fills and places the card
    requestAnimationFrame(() => card?.classList.add('in'));
    card.querySelector('button.close')?.focus({ preventScroll: true });
  }
  function closeCard() {
    if (!openItem) return;
    const it = openItem;
    openItem = null;
    card?.remove(); card = null;
    render(it);
  }
  on(window, 'keydown', (e) => { if (e.key === 'Escape') closeCard(); });
  on(window, 'pointerdown', (e) => { if (openItem && !e.composedPath().includes(host)) closeCard(); }, true);

  function paintUV(it) {
    const uv = it.mark.querySelector('.uv');
    uv.innerHTML = '';
    const r = it.result || {};
    const v = currentVerdict(it);
    const hm = r.imwm?.heatmap;
    if (hm) uv.append(fibers(hm, it));
    else if (r.videoseal?.detected) uv.append(matrixSvg(r.videoseal.bits));
    else if (r.c2pa) uv.append(sealSvg(r.c2pa));
    else if (it.platform) uv.append(labelSeal(it.platform));
    else uv.append(h('div', 'none-msg', v.tone === 'pending' ? 'Checking…' : 'Nothing glows under the lamp'));
  }

  // Where the media's pixels actually sit inside its box (object-fit / object-position aware).
  function mediaRect(el, natW, natH) {
    const W = el.clientWidth, H = el.clientHeight;
    if (!natW || !natH || !W || !H) return { x: 0, y: 0, w: W, h: H };
    const cs = getComputedStyle(el);
    const fit = el.tagName === 'VIDEO' && cs.objectFit === 'fill' ? 'contain' : cs.objectFit; // videos letterbox by default
    let w = W, h = H;
    if (fit === 'contain' || fit === 'scale-down') { const k = Math.min(W / natW, H / natH, fit === 'scale-down' ? 1 : Infinity); w = natW * k; h = natH * k; }
    else if (fit === 'cover') { const k = Math.max(W / natW, H / natH); w = natW * k; h = natH * k; }
    else if (fit === 'none') { w = natW; h = natH; }
    const [px, py] = cs.objectPosition.split(' ').map((v, i) => (v.endsWith('%') ? parseFloat(v) / 100 : null) ?? 0.5);
    return { x: (W - w) * px, y: (H - h) * py, w, h };
  }

  // Watermark "fibers": blocks that carry the expected bit glow like security fibres under UV.
  function fibers(hm, it) {
    const data = Uint8Array.from(atob(hm.data), (c) => c.charCodeAt(0));
    const { rows, cols } = hm;
    const step = Math.max(1, Math.round(Math.max(rows, cols) / 120)); // ~120 dots on the long side
    const R = Math.floor(rows / step), C = Math.floor(cols / step), px = 8;
    const cv = h('canvas', 'fibers');
    cv.width = C * px; cv.height = R * px;
    const g = cv.getContext('2d');
    g.fillStyle = '#F2E34B';
    for (let i = 0; i < R; i++) {
      for (let j = 0; j < C; j++) {
        let s = 0, n = 0;
        for (let a = i * step; a < (i + 1) * step; a++) for (let b = j * step; b < (j + 1) * step; b++) { s += data[a * cols + b]; n++; }
        const strength = Math.max(0, ((s / n) - 0.6) / 0.4); // 0.5 = noise, 1 = watermark intact
        if (strength < 0.15) continue;
        // jitter breaks the grid so it reads as fibres, not a screen
        const jx = ((i * 73 + j * 151) % 7) - 3, jy = ((i * 37 + j * 89) % 7) - 3;
        g.globalAlpha = 0.2 + 0.6 * strength;
        g.beginPath(); g.arc(j * px + px / 2 + jx * 0.5, i * px + px / 2 + jy * 0.5, 0.5 + 1.3 * strength, 0, Math.PI * 2); g.fill();
      }
    }
    // the heatmap covers floor(dim/8)*8 pixels of the image, starting top-left
    const r = it.result || {};
    const m = mediaRect(it.el, r.width, r.height);
    const fx = (cols * 8) / (r.width || cols * 8), fy = (rows * 8) / (r.height || rows * 8);
    Object.assign(cv.style, { left: `${m.x}px`, top: `${m.y}px`, width: `${m.w * fx}px`, height: `${m.h * fy}px` });
    return cv;
  }

  // Video Seal's 256-bit message as a glowing 16x16 dot matrix.
  function matrixSvg(bits) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '-30 -30 220 220');
    svg.classList.add('fibers');
    bits.forEach((b, k) => {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', (k % 16) * 10 + 5); c.setAttribute('cy', Math.floor(k / 16) * 10 + 5);
      c.setAttribute('r', 1.3 + 2.4 * Math.abs(b));
      c.setAttribute('fill', b > 0 ? '#F2E34B' : 'none');
      c.setAttribute('stroke', '#F2E34B'); c.setAttribute('stroke-width', b > 0 ? 0 : 0.8);
      c.setAttribute('opacity', 0.35 + 0.65 * Math.abs(b));
      svg.append(c);
    });
    return svg;
  }

  // Content Credentials: a signature seal with the signer's name around it.
  function sealSvg(c) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.classList.add('seal');
    svg.setAttribute('viewBox', '0 0 200 200');
    const id = `arc${Math.random().toString(36).slice(2)}`;
    const ring = `${(c.signer || 'Unknown signer')} ✦ ${c.validationState === 'Trusted' ? 'on the C2PA trust list' : c.validationState === 'Valid' ? 'signer not verified' : 'not valid'} ✦ `;
    svg.innerHTML = `<defs><path id="${id}" d="M100,100 m-62,0 a62,62 0 1,1 124,0 a62,62 0 1,1 -124,0"/></defs>
      <circle cx="100" cy="100" r="76"/><circle cx="100" cy="100" r="50" style="animation-delay:.25s"/>
      <text><textPath href="#${id}" textLength="388">${esc(ring.repeat(ring.length < 40 ? 2 : 1))}</textPath></text>
      <text class="center" x="100" y="96">${esc(c.validationState === 'Invalid' ? (c.failures.some((x) => /Hash\.mismatch$/.test(x)) ? 'Altered' : 'Not valid')
        : c.aiGenerated ? 'AI-made' : c.aiEdited ? 'AI-edited' : c.claudeProvided ? 'Via Claude' : 'Signed')}</text>
      <text class="center" x="100" y="116" style="font:12px var(--sans);fill:var(--haze)">${esc(c.model || (c.aiGenerated ? 'AI-generated' : c.aiEdited ? 'Edited with AI' : ''))}</text>`;
    return svg;
  }

  // A platform label as a seal: the platform's name and its words around the ring.
  function labelSeal(p) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.classList.add('seal');
    svg.setAttribute('viewBox', '0 0 200 200');
    const id = `arc${Math.random().toString(36).slice(2)}`;
    const ring = `${p.source} label ✦ ${p.text} ✦ `;
    svg.innerHTML = `<defs><path id="${id}" d="M100,100 m-62,0 a62,62 0 1,1 124,0 a62,62 0 1,1 -124,0"/></defs>
      <circle cx="100" cy="100" r="76"/><circle cx="100" cy="100" r="50" style="animation-delay:.25s"/>
      <text><textPath href="#${id}" textLength="388">${esc(ring.repeat(ring.length < 40 ? 2 : 1))}</textPath></text>
      <text class="center" x="100" y="96">${p.tone === 'signed' ? 'CR badge' : 'Labeled'}</text>
      <text class="center" x="100" y="116" style="font:12px var(--sans);fill:var(--haze)">by ${esc(p.source)}</text>`;
    return svg;
  }

  const ACTION_TEXT = {
    'c2pa.created': 'Created', 'c2pa.opened': 'Opened', 'c2pa.edited': 'Edited', 'c2pa.converted': 'Converted',
    'c2pa.placed': 'Placed into', 'c2pa.cropped': 'Cropped', 'c2pa.resized': 'Resized', 'c2pa.color_adjustments': 'Colours adjusted',
    'c2pa.watermarked': 'Watermarked', 'c2pa.watermarked.unbound': 'Watermarked', 'c2pa.published': 'Published',
    'com.anthropic.claude.provided': 'Handed over by Claude',
  };

  function renderCard(it) {
    if (!card) return;
    const r = it.result || {};
    const v = currentVerdict(it);
    card.className = `card tone-${v.tone}${card.classList.contains('in') ? ' in' : ''}`;
    let html = `<h2><i class="dot"></i>${esc(v.title)}</h2>${v.sub ? `<div class="sub">${esc(v.sub)}</div>` : ''}`;

    const c = r.c2pa;
    if (c) {
      const trust = c.validationState === 'Trusted' ? '<span class="ok">On the C2PA trust list</span>'
        : c.validationState === 'Valid' ? 'Valid, but the signer isn\u2019t on the trust list'
        : `<span class="warn">${c.failures.some((x) => /Hash\.mismatch$/.test(x)) ? 'The file changed after it was signed' : 'Not valid'}</span>`;
      const fails = [...new Set(c.failures)].filter((f) => f !== 'signingCredential.untrusted' || c.validationState === 'Invalid');
      html += `<section><h3>Content Credentials <small>${esc(c.validationState)}</small></h3><dl>
        <dt>Signed by</dt><dd>${esc(c.signer)}${c.issuer && c.issuer !== c.signer ? `<br><span style="color:var(--haze)">${esc(c.issuer)}</span>` : ''}</dd>
        <dt>Trust</dt><dd>${trust}</dd>
        ${c.signedAt ? `<dt>Signed</dt><dd>${esc(new Date(c.signedAt).toLocaleString())}</dd>` : ''}
        ${c.model ? `<dt>Tool</dt><dd>${esc(c.model)}</dd>` : ''}
        <dt>Source</dt><dd>${c.aiGenerated ? 'Generated by AI' : c.aiEdited ? 'Edited with generative AI' : c.digitalSourceTypes.length ? esc(c.digitalSourceTypes.join(', ')) : 'Not stated'}</dd>
        ${c.actions.length ? `<dt>History</dt><dd><ol>${c.actions.map((a) => `<li>${esc(ACTION_TEXT[a] || a)}</li>`).join('')}</ol></dd>` : ''}
      </dl>${fails.length ? `<p>${fails.map((f) => esc(describeFailure(f))).join('. ')}.</p>` : ''}</section>`;
    }

    const w = r.imwm;
    if (w && !w.skipped) {
      const hit = w.detected;
      html += `<section><h3>Invisible watermark <small>${hit ? `${Math.round(w.accuracy * 100)}% of bits match` : 'not found'}</small></h3>`;
      if (hit) {
        html += `<dl><dt>Pattern</dt><dd>${esc(w.label.replace(/ \(invisible-watermark/, ' (').replace(/\(\)/, ''))}</dd></dl>`;
        if (w.bits <= 64) html += bitStrip(w);
        html += `<p>Glowing dots on the image show where the pattern survives. Gaps are where edits or compression wiped it out.</p>`;
      } else html += `<p>No Stable Diffusion or FLUX reference watermark. Best match ${Math.round(w.accuracy * 100)}%, chance level is 50%.</p>`;
      html += `</section>`;
    }

    const vs = r.videoseal;
    if (!vs && (it.deep === 'waiting' || it.deep === 'running')) {
      html += `<section><h3>Meta Video Seal <small>checking…</small></h3><p>This check takes a moment longer. The verdict updates if it finds a watermark.</p></section>`;
    }
    if (vs || it.live.length) {
      const hit = vs?.detected || currentVerdict(it).sub.includes('Video Seal');
      html += `<section><h3>Meta Video Seal <small>${hit ? 'watermark present' : 'not found'}</small></h3>`;
      if (vs) html += `<dl><dt>Strength</dt><dd>${vs.meanAbs.toFixed(1)} <span style="color:var(--haze)">(unmarked media stays below ${VS_THRESHOLD})</span></dd></dl>`;
      if (vs?.detected) html += `<div class="matrix">${vs.bits.map((b) => `<i class="${b > 0 ? 'one' : ''}" style="opacity:${(0.3 + 0.7 * Math.abs(b)).toFixed(2)}"></i>`).join('')}</div>
        <p>The 256-bit message it carries. Whoever embedded it can look it up.</p>`;
      if (it.kind === 'video' && vs?.perFrame?.length > 1) {
        const max = Math.max(8, ...vs.perFrame);
        html += `<div class="spark">${vs.perFrame.map((s) => `<i class="${s > VS_THRESHOLD ? 'hit' : ''}" style="height:${Math.max(6, (s / max) * 100)}%"></i>`).join('')}</div>
          <p>Strength across ${vs.perFrame.length} frames, start to end.</p>`;
      }
      if (it.live.length) html += `<p>${it.liveDone ? `Sampled ${it.live.length} frames while it played.` : 'Sampling a few frames while it plays.'} This site streams its videos, so the file can't be checked as a whole.</p>`;
      else if (it.kind === 'video' && it.liveBlocked) html += `<p>This site blocks reading frames while the video plays.</p>`;
      html += `</section>`;
    }

    if (it.platform) {
      html += `<section><h3>${esc(it.platform.source)} label <small>${it.platform.via === 'data' ? 'in the post data' : 'on the post'}</small></h3>
        <dl><dt>Says</dt><dd>“${esc(it.platform.text)}”</dd></dl><p>${esc(it.platform.meaning)} The file itself no longer carries the signal: the platform strips it when it re-encodes uploads.</p></section>`;
    }
    if (it.pixelsOnly) html += '<section><p>The page had already released the original file, so only its pixels were checked. Content Credentials can\u2019t be read here.</p></section>';
    if (it.fileError) html += `<section><p>The whole file couldn\u2019t be checked (${esc(it.fileError)}), so a few frames are sampled instead.</p></section>`;
    if (it.deepError) html += `<section><p>Video Seal couldn\u2019t be checked: ${esc(it.deepError)}.</p></section>`;
    if (r.error) html += `<section><p>${esc(r.error)}</p></section>`;
    html += `<footer><span>${r.ms ? `Checked on this device in ${fmtMs(r.ms + (r.deepMs || 0))}` : 'Checked on this device'}</span><button class="close" type="button">Close</button></footer>`;
    card.innerHTML = html;
    card.querySelector('.close').addEventListener('click', closeCard);
    placeCard(it);
  }

  const fmtMs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

  function bitStrip(w) {
    const n = w.bits;
    const cols = n <= 48 ? 24 : 32;
    // one cell per message bit, in order: lit = decoded bit matches the known pattern
    return `<div class="bits" style="grid-template-columns:repeat(${cols},1fr)" title="Decoded bits that match the expected pattern">${[...(w.match || '')].map((b) => `<i class="${b === '1' ? 'on' : 'off'}"></i>`).join('')}</div>`;
  }

  // Next to what's visible of the media. Placed once: from then on it scrolls with the page like the frame does.
  function placeCard(it) {
    if (!card) return;
    const box = it.el.getBoundingClientRect();
    const r = visibleRect(it, box) || box;
    const W = card.offsetWidth || 344, gap = 12, vw = innerWidth, vh = innerHeight;
    const ch = Math.min(card.offsetHeight || 300, vh - 24);
    let x = r.right + gap, y = Math.max(12, Math.min(r.top, vh - ch - 12));
    if (x + W > vw - 12) x = r.left - W - gap;
    if (x < 12) { x = Math.max(12, Math.min(r.left + 8, vw - W - 12)); y = Math.min(vh - ch - 12, Math.max(12, r.top + 44)); }
    layers.refresh();
    layers.put(cardSpot, layers.layerFor(it.attached.scrollers, false), x, y);
  }

  // Settings change in the popup; every open tab follows.
  const onSettings = (changes, area) => {
    if (stopped || area !== 'sync') return;
    for (const k of Object.keys(settings)) if (changes[k]) settings[k] = changes[k].newValue;
    for (const it of items.values()) { render(it); if (settings.auto && it.state === 'idle' && it.visible) analyze(it); }
  };
  chrome.storage.onChanged.addListener(onSettings);

  // What was right-clicked: "Inspect with Slop Lamp" means that element, not another one with the same file.
  let menuTarget = null;
  on(document, 'contextmenu', (e) => { menuTarget = e.composedPath().find((n) => n instanceof HTMLImageElement || n instanceof HTMLVideoElement) || null; }, { capture: true, passive: true });

  // ---------- page tally + popup bridge ----------
  let tallyT = 0;
  function tally() {
    clearTimeout(tallyT);
    tallyT = setTimeout(() => {
      const found = [...items.values()].filter((it) => { const t = currentVerdict(it).tone; return t !== 'none' && t !== 'pending'; }).length;
      send({ type: 'tally', found }).catch(() => {});
    }, 200);
  }

  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (stopped) return false;
    if (msg.type === 'list') {
      const counts = { found: 0, clean: 0, open: 0, failed: 0 }, found = [];
      for (const it of items.values()) {
        if (it.state === 'idle' && !it.platform) continue;
        const v = currentVerdict(it);
        const status = v.tone === 'pending' || (v.tone === 'none' && v.open) ? 'open' : v.tone !== 'none' ? 'found' : v.failed ? 'failed' : 'clean';
        counts[status]++;
        if (status === 'found' && found.length < 200) found.push({ id: it.id, tone: v.tone, title: v.title, sub: v.sub });
      }
      sendResponse({ counts, found });
    } else if (msg.type === 'reveal') {
      const it = [...items.values()].find((x) => x.id === msg.id);
      if (it) { it.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); setTimeout(() => { if (openItem !== it) toggleOpen(it); }, 450); }
    } else if (msg.type === 'scan') {
      // the whole page, not just what's on screen; icons and thumbnails are still skipped
      for (const it of items.values()) {
        it.asked = true;
        if (it.state === 'idle' && bigEnough(it)) analyze(it, true);
        else if (it.deep === 'waiting') deepCheck(it);
      }
    } else if (msg.type === 'inspect') {
      scan();
      const it = items.get(menuTarget) || [...items.values()].find((x) => x.url === msg.url || srcOf(x.el) === msg.url);
      if (it && openItem !== it) toggleOpen(it);
    }
    return false;
  });

  // ---------- platform labels (Instagram, TikTok, YouTube, Pinterest, ...) ----------
  function applyPlatformLabels() {
    if (stopped || document.hidden) return;
    // post data first (language-independent), then the visible label as a fallback
    for (const { media, source, text, meaning, tone, via } of [...scanMetaData(), ...scanPlatformLabels()]) {
      for (const el of media) {
        consider(el);
        const it = items.get(el);
        if (!it || it.platform) continue;
        it.platform = { source, text, meaning, tone, via: via || 'label' };
        ensureMark(it);
        if (it.visible && it.state === 'idle' && settings.auto) analyze(it);
        render(it); tally();
      }
    }
  }
  every(() => {
    try { applyPlatformLabels(); } catch { /* a site changed its markup; the file checks still work */ }
    if (__DEV__) {
      const busy = [...items.values()].filter((x) => x.mark && x.el.isConnected && (x.state === 'pending' || x.deep === 'waiting' || x.deep === 'running'));
      host.setAttribute('data-busy', JSON.stringify(busy.map((x) => ({ kind: x.kind, url: x.url.slice(0, 60), state: x.state, deep: x.deep, visible: x.visible, since: Math.round((performance.now() - (x.t0 || 0)) / 1000) }))));
      host.setAttribute('data-marks', JSON.stringify(Object.fromEntries([...items.values()].filter((x) => x.mark && x.el.id && x.el.isConnected).slice(0, 40).map((x) => {
        const f = x.mark.querySelector('.frame').getBoundingClientRect(), tone = currentVerdict(x).tone;
        return [x.el.id, { tone, shown: !x.mark.hidden && x.mark.classList.contains('found'), w: Math.round(f.width), live: x.live.length }];
      }))));
      host.setAttribute('data-items', JSON.stringify([...items.keys()].map((x) => x.id)));
      const lab = [...items.values()].filter((x) => x.platform);
      host.setAttribute('data-platform', String(lab.filter((x) => x.el.isConnected).length));
      host.setAttribute('data-platform-items', JSON.stringify(lab.filter((x) => x.el.isConnected).map((x) => ({ kind: x.kind, url: x.url.slice(0, 70), text: x.platform.text, via: x.platform.via, top: Math.round(x.el.getBoundingClientRect().top + scrollY) }))));
    }
  }, 1200);

  chrome.storage.sync.get({ auto: true, showNone: false }).then((s) => {
    Object.assign(settings, s);
    scan();
  });
}
