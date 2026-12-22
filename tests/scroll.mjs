// Do frames stay glued to their images while scrolling, even when the page's main thread is busy?
// Records the screen during a real wheel scroll and measures, in every recorded frame, the gap
// between the image's edge and the frame drawn around it.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ext = path.join(root, 'extension');
const img = fs.readFileSync(path.join(root, 'tests/media/ai.png'));
const body = (inner) => `<!doctype html><body style="margin:0;background:#fff${inner ? ';height:100vh;overflow:hidden' : ''}">
<div style="${inner ? 'height:100vh;overflow-y:auto;' : ''}"><div style="height:500px"></div>
<div style="width:304px;height:304px;margin-left:200px;background:#00f"><img src="/i.jpg" style="display:block;width:300px;height:300px;margin:0;position:relative;top:2px;left:2px"></div><div style="height:6000px"></div></div>
<script>addEventListener('message',()=>{const t=performance.now()+2600;(function busy(){const e=performance.now()+90;while(performance.now()<e);if(performance.now()<t)setTimeout(busy,4)})()})</script>`;
const server = http.createServer((q, r) => (q.url.startsWith('/i.jpg') ? r.writeHead(200, { 'content-type': 'image/png' }).end(img) : r.writeHead(200, { 'content-type': 'text/html' }).end(body(q.url.includes('inner'))))).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: { width: 900, height: 800 }, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let bad = 0;
for (const mode of ['window', 'inner']) {
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/${mode}`);
  await page.waitForTimeout(3500);
  const cdp = await ctx.newCDPSession(page);
  const shots = [];
  cdp.on('Page.screencastFrame', (f) => { shots.push(f.data); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await page.evaluate(() => postMessage('busy'));
  await cdp.send('Input.synthesizeScrollGesture', { x: 600, y: 400, yDistance: -420, speed: 260, gestureSourceType: 'mouse' });
  await cdp.send('Page.stopScreencast');
  const gaps = [], tops = new Set();
  for (const s of shots) {
    const { data, info } = await sharp(Buffer.from(s, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const k = info.width / 900, x = Math.round(350 * k);
    let edge = -1, line = -1;
    for (let y = 0; y < info.height; y++) {
      const p = (y * info.width + x) * 3, [R, G, B] = [data[p], data[p + 1], data[p + 2]];
      if (edge < 0 && B > 150 && R < 110 && G < 110) edge = y; // blue rim just above the image
      if (line < 0 && R > 200 && G < 130 && B > 110 && B < 215) line = y; // pink frame line
    }
    if (edge >= 0 && line >= 0) { gaps.push(Math.abs(line - edge) / k); tops.add(edge); }
  }
  const worst = Math.max(...gaps);
  const ok = gaps.length > 5 && tops.size > 4 && worst <= 5;
  bad += !ok;
  console.log(`${ok ? '✓' : '✗'} ${mode} scroll: ${gaps.length} frames measured at ${tops.size} positions, worst gap ${worst.toFixed(1)} px`);
  await page.close();
}
await ctx.close(); server.close(); process.exit(bad ? 1 : 0);
