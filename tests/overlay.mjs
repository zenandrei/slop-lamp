// Overlay placement and live sampling: cropped carousel slides, dialogs, reused elements, streamed videos.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ext = path.join(root, 'extension'), media = path.join(root, 'tests', 'media');
const AI = '/ai.png', AI2 = '/ai2.png', CLEAN = '/clean.jpg';
const html = `<!doctype html><body style="margin:20px;background:#0c1014;color:#fff">
<div id="car" style="width:300px;height:360px;overflow:hidden"><div id="strip" style="display:flex;width:900px;position:relative">
  <img id="s1" src="${AI}" style="width:300px;height:360px;object-fit:cover"><img id="s2" src="${AI2}" style="width:300px;height:360px;object-fit:cover"></div></div>
<img id="hid" src="${AI}?h" style="opacity:0;width:300px;height:200px;display:block">
<img id="reuse" src="${AI}?r" style="width:300px;height:200px;display:block">
<div style="position:absolute;left:700px;top:20px"><video id="clean" muted loop width="300" height="400"></video><video id="wm" muted loop width="300" height="400"></video></div>
<img id="lazy" style="width:300px;height:200px;display:block">
<div id="dlg" style="display:none;z-index:10;position:fixed;inset:0;background:rgba(0,0,0,.7)"></div>
<div style="position:absolute;left:400px;top:420px"><img id="blobimg" width="250" height="250"><img id="released" width="250" height="250"><video id="blobvid" muted width="250" height="250"></video></div>
<script>
const get = (f) => fetch(f).then((r) => r.blob());
// a MediaStream has no file behind it, like TikTok or Reels
for (const [id, f] of [['clean', '/clean.mp4'], ['wm', '/videoseal.mp4']]) { const src = document.createElement('video'); src.muted = src.loop = true; src.src = f; src.play().then(() => { const v = document.getElementById(id); v.srcObject = src.captureStream(); v.play(); }); }
get('${AI}').then((b) => { blobimg.src = URL.createObjectURL(b); });
get('/videoseal.jpg').then((b) => { const u = URL.createObjectURL(b); released.onload = () => URL.revokeObjectURL(u); released.src = u; });
get('/videoseal.mp4').then((b) => { blobvid.src = URL.createObjectURL(b); });
</script>`;
let logins = 0;
const server = http.createServer((q, r) => {
  const p = path.join(media, q.url.split('?')[0]);
  if (q.url.startsWith('/slow')) return setTimeout(() => fs.createReadStream(path.join(media, 'ai.png')).pipe(r.writeHead(200)), 2500);
  if (q.url.startsWith('/login')) return logins++ ? r.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Sign in</h1>') : fs.createReadStream(path.join(media, 'clean.jpg')).pipe(r.writeHead(200, { 'cache-control': 'no-store' }));
  // an image behind a session cookie and a redirect, as on many signed-in sites
  if (q.url.startsWith('/private')) return r.writeHead(/sid=1/.test(q.headers.cookie || '') ? 302 : 401, { location: '/signed-in.png', 'cache-control': 'no-store' }).end();
  if (q.url.startsWith('/signed-in')) return /sid=1/.test(q.headers.cookie || '') ? fs.createReadStream(path.join(media, 'ai.png')).pipe(r.writeHead(200, { 'cache-control': 'no-store' })) : r.writeHead(401).end();
  if (q.url === '/') return r.setHeader('set-cookie', 'sid=1; Path=/'), r.writeHead(200, { 'content-type': 'text/html' }).end(html);
  if (!fs.existsSync(p)) return r.writeHead(404).end();
  r.writeHead(200, { 'content-length': fs.statSync(p).size }); fs.createReadStream(p).pipe(r);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: { width: 1440, height: 1000 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required'] });
let [sw] = ctx.serviceWorkers(); sw ??= await ctx.waitForEvent('serviceworker');
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/`);
const marks = async () => JSON.parse((await page.getAttribute('slop-lamp', 'data-marks')) || '{}');
let bad = 0;
const check = (name, ok, info) => { bad += !ok; console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : '  ' + JSON.stringify(info)}`); };
await page.waitForTimeout(7000);
let m = await marks();
check('current slide is marked', m.s1?.shown && m.s1.tone === 'ai', m.s1);
check('cropped-away slide is not', !m.s2?.shown, m.s2);
check('transparent image is not', !m.hid?.shown, m.hid);
await page.evaluate(() => { document.getElementById('strip').style.left = '-150px'; });
await page.waitForTimeout(2400); m = await marks();
check('mid-swipe: frames stop at the crop edge', m.s1?.shown && m.s2?.shown && Math.abs(m.s1.w - 150) < 2 && Math.abs(m.s2.w - 150) < 2, [m.s1, m.s2]);
await page.evaluate(() => { document.getElementById('strip').style.left = '-300px'; });
await page.waitForTimeout(2400); m = await marks();
check('after the swipe only slide 2 is marked', !m.s1?.shown && m.s2?.shown, [m.s1, m.s2]);
await page.evaluate(() => { document.getElementById('dlg').style.display = 'block'; });
await page.waitForTimeout(2800); m = await marks();
check('marks hide under a dialog', !Object.values(m).some((x) => x.shown), m);
await page.evaluate((c) => { document.getElementById('dlg').style.display = 'none'; document.getElementById('reuse').src = c; }, CLEAN);
await page.waitForTimeout(3000); m = await marks();
check('reused element loses the old verdict', m.reuse?.tone === 'none', m.reuse);
// a slow answer about the old image must not land on the new one
await page.evaluate((c) => { const i = document.getElementById('reuse'); i.src = '/slow.png'; setTimeout(() => { i.src = `${c}?2`; }, 700); document.getElementById('lazy').src = '/ai.png?lazy'; }, CLEAN);
await page.waitForTimeout(5200); m = await marks();
check('late answer about the previous image is ignored', m.reuse?.tone === 'none', m.reuse);
check('image without an address at first is picked up', m.lazy?.tone === 'ai', m.lazy);
const under = await page.evaluate(() => { const b = document.getElementById('reuse').getBoundingClientRect(); return document.elementFromPoint(b.left + 18, b.top + 17).id; });
check('clean image: nothing invisible catches clicks', under === 'reuse', under);
await page.evaluate(() => document.getElementById('lazy').remove());
await page.waitForTimeout(5000); m = await marks();
check('removed image is forgotten', !m.lazy && !JSON.parse(await page.getAttribute('slop-lamp', 'data-items')).includes('lazy'), m.lazy);
// a page that answers with something that isn't an image is not a clean result
const list = () => sw.evaluate(async () => chrome.tabs.sendMessage((await chrome.tabs.query({ url: 'http://127.0.0.1/*' }))[0].id, { type: 'list' }, { frameId: 0 }));
await page.evaluate(() => { document.getElementById('reuse').src = '/private.png'; });
await page.waitForTimeout(3000); m = await marks();
check('image behind a sign-in redirect is checked', m.reuse?.tone === 'ai', m.reuse);
await page.evaluate(() => { document.getElementById('reuse').src = '/login.png'; });
await page.waitForTimeout(4500); m = await marks();
const l = await list();
check('unreadable file counts as failed, not clean', l.counts.failed === 1, l.counts);
const a = await marks(); await page.waitForTimeout(4000); const b = await marks();
check('clean streamed video: sampling stops', a.clean?.live >= 8 && a.clean.live === b.clean.live && b.clean.live <= 20, [a.clean, b.clean]);
check('watermarked streamed video: found, sampling stops', b.wm?.tone === 'mark' && a.wm.live === b.wm.live && b.wm.live <= 20, [a.wm, b.wm]);
check('in-memory image: Content Credentials read', b.blobimg?.tone === 'ai', b.blobimg);
check('in-memory image, file released: watermark still found', b.released?.tone === 'mark', b.released);
check('in-memory video file: checked as a whole, not sampled', b.blobvid?.tone === 'mark' && b.blobvid.live === 0, b.blobvid);
console.log(bad ? `${bad} failed` : 'all passed');
await ctx.close(); server.close(); process.exit(bad ? 1 : 0);
