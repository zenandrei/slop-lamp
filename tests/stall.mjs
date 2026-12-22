// A download that never finishes: the "Scanning" chip must still clear.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const ext = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'extension');
const image = fs.readFileSync(path.join(import.meta.dirname, 'media', 'ai.png'));
let served = false;
const server = http.createServer((req, res) => {
  // the page gets its image; the extension's own download of it never finishes
  if (req.url.startsWith('/stall') && !served) { served = true; return res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(image); }
  if (req.url.startsWith('/stall')) { res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': 500000 }); res.write(Buffer.alloc(1000)); return; } // never ends
  res.writeHead(200, { 'content-type': 'text/html' }).end('<img src="/stall.jpg" style="display:block;width:400px;height:400px;background:#ccc">');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
const t0 = Date.now();
let seen = false, cleared = false;
while (Date.now() - t0 < 40000 && !cleared) {
  await page.waitForTimeout(500);
  const busy = JSON.parse((await page.getAttribute('slop-lamp', 'data-busy').catch(() => null)) || 'null');
  if (busy?.some((b) => b.url.includes('/stall'))) seen = true;
  else if (busy && seen) cleared = true;
}
console.log(cleared ? `✓ the scan started, then gave up after ${Math.round((Date.now() - t0) / 1000)} s` : `✗ ${seen ? 'still scanning after 40 s' : 'the scan never started'}`);
await ctx.close(); server.close(); process.exit(cleared ? 0 : 1);
