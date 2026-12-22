// Parts that need no browser: the watermark decoder, verdicts, and the label patterns.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import sharp from 'sharp';
import { decodeImwm } from '../lib/imwm.js';
import { summarize } from '../lib/c2pa-summary.js';
import { verdict } from '../extension/src/verdict.js';

const pixels = async (f) => { const { data, info } = await sharp(path.join(import.meta.dirname, 'media', f)).removeAlpha().raw().toBuffer({ resolveWithObject: true }); return decodeImwm(data, info.width, info.height, 3); };

test('invisible-watermark: finds the SDXL pattern', async () => {
  const r = await pixels('imwm.png');
  assert.equal(r.detected, true); assert.equal(r.best.message, 'sdxl'); assert.ok(r.best.accuracy > 0.95);
});
test('invisible-watermark: stays quiet on a clean image', async () => assert.equal((await pixels('clean.jpg')).detected, false));

const store = (state, source, action = 'c2pa.created') => summarize({ active_manifest: 'm', validation_state: state, manifests: { m: { signature_info: { common_name: 'OpenAI Media Service' }, assertions: [{ label: 'c2pa.actions.v2', data: { actions: [{ action, digitalSourceType: source }] } }] } } });
const AI = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia', CAMERA = 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture';
test('verdicts', () => {
  assert.equal(verdict({ c2pa: store('Trusted', AI) }).tone, 'ai');
  assert.equal(verdict({ c2pa: store('Invalid', AI) }).tone, 'broken');
  assert.equal(verdict({ c2pa: store('Trusted', CAMERA) }).tone, 'signed');
  assert.equal(verdict({ c2pa: store('Trusted', AI.replace('trainedA', 'compositeWithTrainedA')) }).title, 'Edited with AI');
  assert.equal(verdict({ c2pa: store('Trusted', AI.replace('trainedA', 'a')) }).tone, 'signed', 'maths art is not AI');
  assert.match(verdict({ c2pa: store('Valid', AI) }).sub, /not verified/);
  assert.equal(verdict({ c2pa: store('Invalid', undefined, 'com.anthropic.claude.provided') }).tone, 'broken', 'an invalid credential proves nothing');
  assert.equal(verdict({ videoseal: { detected: true } }).tone, 'mark');
  assert.equal(verdict({}).tone, 'none');
});

test('Meta label text: labels match, buttons do not', async () => {
  globalThis.location = { hostname: 'example.com', href: 'https://example.com/' };
  globalThis.addEventListener ??= () => {};
  const { META_LABEL } = await import('../extension/src/platform-labels.js');
  for (const t of ['AI content', 'AI info', 'Made with AI', 'ИИ-контент', 'KI-Inhalt', 'Contenu IA', 'Contenido de IA', 'Yapay zeka içeriği']) assert.ok(META_LABEL.test(t), t);
  for (const t of ['AI', 'Follow', 'Ask Meta AI', 'Edit with AI', 'Meta AI', 'Imagine with AI', 'AI tools', 'Learn AI', '#ai']) assert.ok(!META_LABEL.test(t), t);
});
