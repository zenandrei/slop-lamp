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
  const trim = (c, max) => { while (c.size > max) c.delete(c.keys().next().value); }; // endless feeds: keep the newest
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
    if (all.length > 1000) all.splice(0, all.length - 1000);
    if (pendingFb.length > 200) pendingFb.splice(0, pendingFb.length - 200);
    trim(seen, 5000); trim(storyFiles, 1000);
  }

  // debug hook for test tooling: run the scanner on a string and report errors instead of swallowing them
  if (__DEV__) window.__slopLampMetaDebug = (t) => { try { const before = all.length; scan(JSON.parse(t)); return `ok, +${all.length - before} hits`; } catch (e) { return String(e && e.stack || e).slice(0, 400); } };

  const FLAGS = /"(ai_label_info|ai_info_label|gen_ai_label_info|genai_label|ai_generated_label|was_detected_as_ai_generated|ai_generated_detected_info)"/;
  // a flagged Facebook story may get its attachments in a later response
  const useful = (text) => FLAGS.test(text) || (pendingFb.length > 0 && text.includes('"attachments"'));
  function parseAll(text) {
    if (!text || !useful(text)) return;
    const body = text.replace(/^for \(;;\);/, '');
    let json;
    try { json = JSON.parse(body); } catch { /* streamed: one JSON object per line */ }
    if (json) return scan(json);
    for (const line of body.split('\n')) {
      if (!useful(line)) continue;
      try { scan(JSON.parse(line)); } catch { /* not JSON */ }
    }
  }

  // 1. Data embedded in the page. A big inline script appears before its text has finished streaming in,
  // so it's read once something follows it, or once the document is complete.
  const unread = new Set();
  const readScripts = () => {
    for (const s of unread) {
      if (document.readyState === 'loading' && !s.nextSibling) continue;
      unread.delete(s);
      try { parseAll(s.textContent); } catch { /* never break the page */ }
    }
  };
  const isData = (n) => n.nodeName === 'SCRIPT' && n.type === 'application/json';
  const collect = (n) => { if (isData(n)) unread.add(n); else if (n.nodeType === 1 && n.firstElementChild) n.querySelectorAll('script[type="application/json"]').forEach((s) => unread.add(s)); };
  new MutationObserver((muts) => { for (const m of muts) m.addedNodes.forEach(collect); if (unread.size) readScripts(); }).observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', readScripts);
  document.querySelectorAll('script[type="application/json"]').forEach((s) => unread.add(s));
  readScripts();

  // 2. Posts loaded while scrolling: read copies of the site's API responses
  const interesting = (u) => /graphql|\/api\/v1\/|\/ajax\/|bulk-route-definitions/.test(String(u));
  // Some responses stream for a long time: handle each finished line as it arrives, and give up on huge ones.
  async function readCopy(res) {
    if (!res.body) return;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '', total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 12e6) { reader.cancel().catch(() => {}); return; }
      const lines = (rest + value).split('\n');
      rest = lines.pop();
      lines.forEach(parseAll);
    }
    parseAll(rest);
  }
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    try {
      const u = args[0] instanceof Request ? args[0].url : args[0];
      if (interesting(u)) p.then((r) => readCopy(r.clone())).catch(() => {});
    } catch { /* never break the page */ }
    return p;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (interesting(url)) this.addEventListener('load', () => { try { if (this.responseType === '' || this.responseType === 'text') parseAll(this.responseText); } catch { /* ignore */ } });
    return origOpen.call(this, method, url, ...rest);
  };
})();
