// Runs every test file at once. Needs a development build first: npm run build && npx playwright install chromium
import { spawn } from 'node:child_process';
import path from 'node:path';
const run = (args) => new Promise((done) => {
  const p = spawn(process.execPath, args.map((a) => (a.endsWith('.mjs') ? path.join(import.meta.dirname, a) : a)));
  let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code, signal) => { const ok = code === 0; console.log(`\n== ${args.at(-1)} ${ok ? 'ok' : `FAILED (${signal || code})`}\n${out.trim()}`); done(ok); });
});
const codes = await Promise.all([['--test', 'unit.mjs'], ['overlay.mjs'], ['scroll.mjs'], ['stall.mjs']].map(run));
process.exit(codes.every(Boolean) ? 0 : 1);
