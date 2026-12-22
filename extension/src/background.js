// Service worker: routes page requests to the offscreen analyzer, caches results per URL,
// and keeps the toolbar badge in sync with what each tab found.

const cache = new Map(); // phase + page host + url -> { at, result promise }
if (__DEV__) self.__slopCache = cache; // for test tooling
const MAX_CACHE = 500, MAX_AGE = 10 * 60_000; // the same address can serve something else later
let creating = null;

async function ensureOffscreen() {
  if (creating) return creating;
  if (await chrome.offscreen.hasDocument()) return;
  // hasDocument() can race with a create that's in flight: re-check, and treat "already exists" as success
  creating ??= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Decode images and videos and run watermark detectors locally.',
  }).catch((e) => { if (!/single offscreen/i.test(String(e?.message))) throw e; })
    .finally(() => { creating = null; });
  await creating;
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

// phase: 'fast' (C2PA + invisible-watermark) or 'deep' (Video Seal)
function analyze(url, kind, phase, page, data) {
  const key = `${phase}:${kind}:${url}`;
  const old = cache.get(key);
  if (old && old.page === page && Date.now() - old.at < MAX_AGE) return old.p;
  const p = toOffscreen({ type: phase === 'deep' ? 'deep' : 'analyze', url, kind, page, data }).catch((e) => ({ url, kind, error: String(e?.message || e) }));
  const entry = { at: Date.now(), page, p };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  p.then((r) => { if (r?.error && cache.get(key) === entry) cache.delete(key); });
  return p;
}

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false; // meant for the offscreen document
  if (msg?.type === 'analyze' || msg?.type === 'deep') {
    analyze(msg.url, msg.kind, msg.type === 'deep' ? 'deep' : 'fast', hostOf(sender.url), msg.data).then(sendResponse);
    return true;
  }
  if (msg?.type === 'frame') {
    toOffscreen(msg).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === 'tally' && sender.tab?.id != null) {
    const n = msg.found;
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: n ? String(n) : '' });
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#5B21D6' });
    chrome.action.setBadgeTextColor?.({ tabId: sender.tab.id, color: '#F7F5FF' });
    return false;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: 'inspect', title: 'Inspect with Slop Lamp', contexts: ['image', 'video'] }));
  // Tabs opened before an install, update or reload still hold the old (now disconnected) content
  // script. Give them the new one; it replaces the old overlay.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const t of tabs) {
    chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['dist/content.js'] }).catch(() => {});
    if (/^https:\/\/([^/]+\.)?(instagram|facebook|threads)\.(com|net)\//.test(t.url || '')) {
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['dist/meta-main.js'], world: 'MAIN' }).catch(() => {});
    }
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'inspect' || tab?.id == null) return;
  const frameId = info.frameId || 0;
  try {
    // embedded frames aren't scanned on their own; start there when asked
    if (frameId) await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, files: ['dist/content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'inspect', url: info.srcUrl }, { frameId });
  } catch { /* a page extensions can't run on */ }
});

// ---------- development builds: reload automatically after `npm run build` ----------
// The build writes build-id.txt. The id the extension started with is kept in session storage,
// which survives service-worker restarts but is cleared when the extension reloads.
async function checkBuild() {
  try {
    const id = (await (await fetch(chrome.runtime.getURL('build-id.txt'), { cache: 'no-store' })).text()).trim();
    const { bootBuild } = await chrome.storage.session.get('bootBuild');
    if (!bootBuild) await chrome.storage.session.set({ bootBuild: id });
    else if (bootBuild !== id) {
      console.info('[Slop Lamp] new build on disk, reloading');
      chrome.runtime.reload(); // onInstalled then re-injects the new content script into open tabs
    }
  } catch { /* build-id.txt missing: packed install */ }
}
if (__DEV__) {
  checkBuild();
  setInterval(checkBuild, 1500);
  chrome.runtime.onMessage.addListener(() => { checkBuild(); return false; }); // wakes on page activity too
  chrome.tabs.onUpdated.addListener((_id, info) => { if (info.status === 'loading') checkBuild(); });
}
