// Runs in the page's own JS world on Instagram, Facebook and Threads (manifest: "world": "MAIN").
// Meta marks labeled posts in the post data itself, e.g. Instagram:
//   "ai_label_info": { "attribution_label_text": "AI content", "subtitle_text": "AI content" }
// That field is language-independent, unlike the visible label. We read it from the JSON embedded in
// the page and from the site's own API responses, and hand the hits to the content script.
// Read-only: requests are never changed, only their responses' copies are read.
(() => {
  if (window.__slopLampMeta) return;
  window.__slopLampMeta = true;

  const AI_KEYS = /^(ai_label_info|ai_info_label|gen_ai_label_info|genai_label|ai_generated_label)$/; // Instagram first; others seen on Meta surfaces
  const seen = new Set();
  const all = []; // every hit so far: the content script starts later and asks for them
  if (__DEV__) window.__slopLampMetaHits = all;
  const send = (hits) => window.dispatchEvent(new CustomEvent('slop-lamp-meta', { detail: JSON.stringify(hits) })); // string: crosses JS worlds
  window.addEventListener('slop-lamp-meta-request', () => all.length && send(all));

  const fileKey = (u) => { try { return new URL(u, location.href).pathname.split('/').pop(); } catch { return null; } };

  // Collect every media URL inside a post object (single, carousel, video, Facebook photo shapes).
  function mediaUrls(post, maxDepth = 6) {
    const urls = new Set();
    const walk = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > maxDepth) return;
      if (Array.isArray(o)) { o.forEach((x) => walk(x, depth + 1)); return; }
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string' && /^https?:\/\/[^"]+\.(jpe?g|png|webp|heic|mp4)(\?|$)/i.test(v) && /url|uri|src|display/i.test(k)) urls.add(fileKey(v));
        else if (v && typeof v === 'object' && /image|video|candidate|carousel|media|photo|thumbnail|attachment|display|styles|subattachments|nodes|all_subattachments/i.test(k)) walk(v, depth + 1);
        else if (Array.isArray(v) && /edges|nodes/.test(k)) walk(v, depth + 1);
      }
    };
    walk(post, 0);
    return [...urls].filter(Boolean);
  }

  // Facebook stories: media lives in the story's attachments, the AI flags in a sibling "strategy".
  const storyFiles = new Map(); // story id -> media file names
  const pendingFb = []; // Facebook hits waiting for their story's media

  function scan(json) {
    const hits = [];
    const visit = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 80) return;
      if (Array.isArray(o)) { for (const x of o) visit(x, depth + 1); return; }
      // Facebook story with attachments: remember its media by story id
      if (typeof o.id === 'string' && o.attachments && !storyFiles.has(o.id)) {
        const files = mediaUrls(o.attachments, 12);
        if (files.length) storyFiles.set(o.id, files);
      }
      // Facebook: { ai_generated_detected_info, was_self_disclosed_as_ai_generated, was_detected_as_ai_generated, zero_click_transparency_label, story: { id } }
      if ('was_detected_as_ai_generated' in o || o.ai_generated_detected_info) {
        const detected = !!o.was_detected_as_ai_generated, self = !!o.was_self_disclosed_as_ai_generated;
        const type = o.ai_generated_detected_info?.gen_ai_transparency_type || null;
        if (detected || self || type) {
          const storyId = o.story?.id || null;
          const key = `fb|${storyId}`;
          if (!seen.has(key)) {
            seen.add(key);
            pendingFb.push({ key: 'was_detected_as_ai_generated', text: o.zero_click_transparency_label || 'AI', storyId, id: storyId, code: null,
              method: [detected && 'detected', self && 'self-disclosed'].filter(Boolean).join(' and ') || null, type, files: [] });
          }
        }
      }
      for (const [k, v] of Object.entries(o)) {
        if (AI_KEYS.test(k) && v) { // Instagram / Threads: "ai_label_info": { attribution_label_text }
          const text = typeof v === 'object' ? (v.attribution_label_text || v.label_text || v.title || v.subtitle_text || 'AI') : String(v);
          const code = o.code || o.shortcode || null;
          const id = String(o.pk || o.id || code || '');
          const key = `${id}|${text}`;
          if (!seen.has(key)) {
            seen.add(key);
            // Instagram / Threads: "gen_ai_detection_method": { "detection_method": "SELF_DISCLOSURE_FLOW" | ... }
            const dm = o.gen_ai_detection_method?.detection_method || null;
            const method = !dm ? null : /SELF_DISCLOSURE/.test(dm) ? 'self-disclosed' : 'detected';
            hits.push({ key: k, text, code, id, method, type: dm && method === 'detected' ? dm : null, files: mediaUrls(o) });
          }
        } else if (v && typeof v === 'object') visit(v, depth + 1);
      }
    };
    visit(json, 0);
    // resolve Facebook hits whose story media we've now seen
    for (let i = pendingFb.length - 1; i >= 0; i--) {
      const h = pendingFb[i];
      const files = storyFiles.get(h.storyId);
      if (files) { h.files = files; hits.push(h); pendingFb.splice(i, 1); }
    }
    if (hits.length) { all.push(...hits); send(hits); }
  }

  // debug hook for test tooling: run the scanner on a string and report errors instead of swallowing them
  if (__DEV__) window.__slopLampMetaDebug = (t) => { try { const before = all.length; scan(JSON.parse(t)); return `ok, +${all.length - before} hits`; } catch (e) { return String(e && e.stack || e).slice(0, 400); } };

  function parseAll(text) {
    if (!text || text.indexOf('ai_') < 0) return;
    // Facebook stories need their attachments too, so a page with AI flags is parsed as a whole
    if (!/"(ai_label_info|ai_info_label|gen_ai_label_info|genai_label|ai_generated_label|was_detected_as_ai_generated|ai_generated_detected_info)"/.test(text) && !pendingFb.length) return;
    const body = text.replace(/^for \(;;\);/, '');
    try { scan(JSON.parse(body)); return; } catch { /* streamed: one JSON object per line */ }
    for (const line of body.split('\n')) { if (line.includes('ai_')) { try { scan(JSON.parse(line)); } catch { /* skip */ } } }
  }

  // 1. Data embedded in the page
  // Big inline scripts are inserted before their text has finished streaming in, so a script is
  // re-read whenever its length changes, not just the first time it's seen.
  const scannedLen = new WeakMap();
  const scanScripts = () => document.querySelectorAll('script[type="application/json"]').forEach((s) => {
    const len = s.textContent.length;
    if (scannedLen.get(s) === len) return;
    scannedLen.set(s, len);
    parseAll(s.textContent);
  });
  new MutationObserver(scanScripts).observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', scanScripts);
  window.addEventListener('load', scanScripts);
  scanScripts();

  // 2. Posts loaded while scrolling: read copies of the site's API responses
  const interesting = (u) => /graphql|\/api\/v1\/|\/ajax\/|bulk-route-definitions/.test(String(u));
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    try {
      const u = args[0] instanceof Request ? args[0].url : args[0];
      if (interesting(u)) p.then((r) => r.clone().text().then(parseAll)).catch(() => {});
    } catch { /* never break the page */ }
    return p;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (interesting(url)) this.addEventListener('load', () => { try { if (this.responseType === '' || this.responseType === 'text') parseAll(this.responseText); } catch { /* ignore */ } });
    return origOpen.call(this, method, url, ...rest);
  };
})();
