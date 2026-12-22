// Platform AI labels. Social networks strip C2PA and most watermarks when they re-encode an upload,
// but several read those signals first (or ask the creator) and show their own label. We find that
// label in the page and attach it to the post's image or video. Read-only: nothing is clicked or sent.

const META_HOST = /(^|\.)(instagram|facebook|threads)\.(com|net)$/;
export const isMetaSite = () => META_HOST.test(location.hostname);
const metaName = () => (/instagram\./.test(location.hostname) ? 'Instagram' : /threads\./.test(location.hostname) ? 'Threads' : 'Facebook');
// where YouTube puts its disclosure, as opposed to comments and other people's text
const youtubeShorts = () => location.pathname.startsWith('/shorts/');
const youtubeInfo = () => (youtubeShorts() ? 'ytd-reel-video-renderer[is-active]' : 'ytd-watch-metadata, ytd-structured-description-content-renderer');

const SITES = [
  {
    // Instagram, Facebook and Threads: "AI content" (2026), older "AI info" / "Made with AI", in the UI's language.
    // No stable attribute: it's a clickable label (button / role=button, never a link) with the exact wording.
    // This is the fallback; the post data below comes first and also teaches us the wording in the UI's language.
    name: () => metaName(),
    host: META_HOST,
    find: () => [...document.querySelectorAll('button, [role="button"]')].filter((e) => {
      if (e.childElementCount > 4 || e.closest('a[href]')) return false;
      const t = (e.textContent || '').trim();
      return t.length < 40 && (META_LABEL.test(t) || learned.has(t));
    }),
    meaning: (name) => `${name} adds this when the file carried an AI signal from the tool that made it, or when the creator discloses it.`,
  },
  {
    name: () => 'TikTok',
    host: /(^|\.)tiktok\.com$/,
    find: () => [...document.querySelectorAll('[data-e2e="aigc-tag"]')],
    meaning: () => 'TikTok adds this when the creator labels the video, or when it finds Content Credentials from an AI tool.',
  },
  {
    // Shown on watch pages ("How this content was made") and on Shorts. The label sits far from the
    // player in the DOM, so it is tied to the page's main video instead of the nearest media.
    name: () => 'YouTube',
    host: /(^|\.)youtube\.com$/,
    find: () => [...document.querySelectorAll(youtubeInfo())].flatMap((box) => [...box.querySelectorAll('span, div, yt-formatted-string, p')]).filter((e) => !e.closest('#comments, ytd-comments') && leafText(e,
      /^(Altered or synthetic content|Изменённый или синтетический контент|Измененный или синтетический контент|Contenido alterado o sintético|Conteúdo alterado ou sintético|Contenu retouché ou synthétique|Veränderte oder synthetische Inhalte|Contenuti alterati o sintetici)$/i)),
    media: () => [document.querySelector(youtubeShorts() ? 'ytd-reel-video-renderer[is-active] video, #shorts-player video' : '#movie_player video')],
    meaning: () => 'YouTube shows this when the creator discloses realistic altered or synthetic content, or the video carries Content Credentials from an AI tool.',
  },
  {
    name: () => 'Pinterest',
    host: /(^|\.)pinterest\.(com|[a-z]{2}|com?\.[a-z]{2})$/,
    find: () => [...document.querySelectorAll('div, span')].filter((e) => leafText(e,
      /^(AI modified|AI-modified|Изменено с помощью ИИ|Изменено ИИ|Modificado con IA|Modificado por IA|Modifié par l[’']IA|Mit KI bearbeitet|KI-bearbeitet|Modificato con l[’']IA)$/i)),
    meaning: () => 'Pinterest adds this when the image metadata says it was made or edited with AI, or the creator says so.',
  },
  {
    // LinkedIn keeps Content Credentials on its servers and shows a "CR" badge; the served file has none.
    // The badge alone doesn't say AI: the details only appear when it's clicked.
    name: () => 'LinkedIn',
    host: /(^|\.)linkedin\.com$/,
    find: () => [...document.querySelectorAll('button[aria-label]')].filter((e) =>
      /content credentials|учетн\S* данн\S* контента|credenciales de contenido|credenciais de conteúdo|identifiants de contenu|Inhaltsnachweis/i.test(e.getAttribute('aria-label'))),
    text: () => 'Content Credentials',
    tone: 'signed',
    meaning: () => 'LinkedIn shows a CR badge when the upload carried Content Credentials. Click it on the post to see who signed it and whether AI was used.',
  },
];

// Meta's label in its main UI languages. Exact wording only: "AI tools" or "Ask Meta AI" are ordinary buttons.
export const META_LABEL = new RegExp(
  '^(AI (content|info)|Made with AI|ИИ-контент|Информация об ИИ|Сделано с помощью ИИ|Контент ШІ|ШІ-контент|Інформація про ШІ|' +
  'Contenido de IA|Info\\.? de IA|Información de IA|Hecho con IA|Conteúdo de IA|Informações de IA|Feito com IA|' +
  "Contenu (d[’']|de l[’'])?IA|Infos? (sur l[’'])?IA|Créé avec (l[’'])?IA|KI-Inhalte?|KI-Infos?|Mit KI erstellt|" +
  "Contenuti? (di |dell[’'])?IA|Info(rmazioni)? (sull[’'])?IA|Creato con (l[’'])?IA|Yapay zeka (içeriği|bilgisi))$", 'i');

function leafText(e, re) {
  if (e.childElementCount > 2) return false;
  const t = (e.textContent || '').trim();
  return t.length < 60 && re.test(t);
}

const big = (m) => { const r = m.getBoundingClientRect(); return r.width >= 150 && r.height >= 150; };

// ---- Meta post data (from src/meta-main.js): language-independent ----
// It arrives through the page, so it's the site's own claim, like a label. Anything malformed is dropped.
const byFile = new Map(), byCode = new Map(), learned = new Set();
const KEEP = 3000; // posts; an endless feed shouldn't grow these forever
const remember = (map, k, v) => { map.delete(k); map.set(k, v); if (map.size > KEEP) map.delete(map.keys().next().value); };
const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);
addEventListener('slop-lamp-meta', (e) => {
  let hits;
  try { hits = JSON.parse(e.detail); } catch { return; }
  if (!Array.isArray(hits)) return;
  for (const raw of hits.slice(0, 500)) {
    const text = str(raw?.text, 60)?.trim();
    if (!text) continue;
    const hit = { text, method: str(raw.method, 40), type: str(raw.type, 60) };
    if (text.length > 3 && text.length < 40 && learned.size < 20) learned.add(text);
    if (Array.isArray(raw.files)) for (const name of raw.files.slice(0, 100)) if (str(name, 200)) remember(byFile, name, hit);
    if (/^[\w-]{5,40}$/.test(raw.code || '')) remember(byCode, raw.code, hit);
  }
});
const fileKey = (u) => { try { return new URL(u, location.href).pathname.split('/').pop(); } catch { return null; } };
if (isMetaSite()) dispatchEvent(new CustomEvent('slop-lamp-meta-request')); // replay hits found before we loaded

const HOW = {
  PROVENANCE_DETECTED_CREATED: 'it found AI provenance data (C2PA or IPTC) in the upload',
  PROVENANCE_DETECTED_MODIFIED: 'it found provenance data saying the upload was edited with AI',
  PAIGM_CLASSIFIER: "Meta's own AI-image classifier flagged it",
};
const describe = (name, hit, fallback) => {
  if (!hit.method) return fallback;
  const parts = [];
  if (/detected/.test(hit.method)) parts.push(`${name} detected it: ${HOW[hit.type] || `detection type ${String(hit.type).toLowerCase().replace(/_/g, ' ')}`}.`);
  if (/self-disclosed/.test(hit.method)) parts.push('The creator also disclosed it as AI when posting.'.replace('also ', /detected/.test(hit.method) ? 'also ' : ''));
  return `From ${name}'s post data. ${parts.join(' ')}`;
};

/** Labels found in Meta's post data: [{ media, source, text, meaning, via: 'data' }] */
export function scanMetaData() {
  if (!isMetaSite() || (!byFile.size && !byCode.size)) return [];
  const name = metaName();
  const meaning = `${name}'s post data marks this post as AI (ai_label_info). ${name} sets it when the file carried an AI signal from the tool that made it, or when the creator discloses it.`;
  const out = [];
  // images: exact CDN file name match
  for (const img of document.images) {
    const hit = byFile.size && byFile.get(fileKey(img.currentSrc || img.src));
    if (hit && big(img)) out.push({ media: [img], source: name, text: hit.text, meaning: describe(name, hit, meaning), via: 'data' });
  }
  // videos (blob: URLs) and anything else: through the post's /p/CODE, /post/CODE (Threads) or /reel/CODE link
  const codeOf = (path) => (path?.match(/\/(?:p|post|reels?)\/([\w-]+)/) || [])[1];
  const links = [...document.querySelectorAll('a[href*="/p/"], a[href*="/post/"], a[href*="/reel/"]')].map((a) => ({ a, code: codeOf(a.getAttribute('href')) })).filter((l) => l.code);
  const add = (hit, media) => { if (media.length) out.push({ media, source: name, text: hit.text, meaning: describe(name, hit, meaning), via: 'data' }); };
  const here = byCode.get(codeOf(location.pathname));
  if (here) add(here, [document.querySelector('main video, article video')].filter((v) => v && big(v)));
  for (const { a, code } of links) {
    const hit = byCode.get(code);
    if (!hit) continue;
    const box = nearestWithMedia(a);
    // a container that also links to other posts is too wide
    if (box && !links.some((l) => l.code !== code && box.contains(l.a))) add(hit, ownMedia(box, a).filter((m) => m.tagName === 'VIDEO' || byFile.get(fileKey(m.currentSrc || m.src)) === hit));
  }
  return out;
}

const ownMedia = (box, el) => mediaIn(box).filter((m) => m.closest(POST) === el.closest(POST));
const mediaIn = (box) => [...box.querySelectorAll('video, img')].filter(big);
const POST = 'article, [role="article"], [data-e2e="recommend-list-item-container"], [data-test-id="closeup-container"]';
/** The smallest container around a label or link that also holds large media, without leaving its post. */
function nearestWithMedia(el) {
  const post = el.closest(POST);
  let box = el.parentElement;
  for (let i = 0; box && i < 14; i++, box = box.parentElement) {
    // no post around it, and several posts inside: that's the feed, and this post's media hasn't loaded yet
    if (!post && box.querySelectorAll(POST).length > 1) return null;
    // media in a quoted post or a comment isn't this post's
    if (mediaIn(box).some((m) => m.closest(POST) === post)) return box;
    if (box === post) return null;
  }
  return null;
}

/** Returns [{ media: Element[], source, text, meaning }] for labels currently in the page. */
export function scanPlatformLabels() {
  const site = SITES.find((s) => s.host.test(location.hostname));
  if (!site) return [];
  const name = site.name(), labels = site.find();
  const out = [];
  for (const label of labels) {
    const found = { source: name, text: site.text ? site.text(label) : (label.textContent || '').trim(), meaning: site.meaning(name), tone: site.tone };
    if (site.media) { // the label belongs to the page's main player
      out.push({ ...found, media: site.media().filter(Boolean) });
      break;
    }
    const box = nearestWithMedia(label);
    // a container with another post's label in it is too wide
    if (box && !labels.some((l) => box.contains(l) && !l.contains(label) && !label.contains(l))) out.push({ ...found, media: ownMedia(box, label) });
  }
  return out.filter((x) => x.media.length);
}
