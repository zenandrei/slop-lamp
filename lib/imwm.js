// JS port of the `invisible-watermark` dwtDct decoder (imwatermark/maxDct.py), as used by the
// Stable Diffusion 1.x/2.x reference scripts, SDXL (sgm + diffusers) and FLUX reference code.
// Pure function on pixels: works in Node and in the browser (ImageData).
//
// Algorithm (decode): U channel of YUV -> 1-level Haar DWT -> approximation band cA ->
// 4x4 blocks in raster order; in each block take the largest-|value| coefficient except
// the first; bit = (|v| mod 36) > 18. Block n votes for message bit n % L; average the votes.
//
// The pipelines that embed it differ in channel order (BGR vs RGB passed as BGR) and in the
// colour-conversion offset (uint8 -> 128, float -> 0.5), so all four combinations are tried.

const SCALE = 36;
const BLOCK = 4;

const bitsFromBinary = (s) => [...s].map(Number);
const bitsFromBytes = (str) => [...new TextEncoder().encode(str)].flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >> i) & 1));

export const IMWM_MESSAGES = [
  { id: 'sdxl', label: 'Stable Diffusion XL / FLUX (invisible-watermark)', bits: bitsFromBinary('101100111110110010010000011110111011000110011110'), threshold: 0.875 },
  { id: 'sd1', label: 'Stable Diffusion 1.x (invisible-watermark "StableDiffusionV1")', bits: bitsFromBytes('StableDiffusionV1'), threshold: 0.75 },
  { id: 'sd2', label: 'Stable Diffusion 2.x (invisible-watermark "SDV2")', bits: bitsFromBytes('SDV2'), threshold: 0.9 },
];

const VARIANTS = [
  { id: 'f-bgr', swap: false, float: true },
  { id: 'u8-rgb', swap: true, float: false },
  { id: 'f-rgb', swap: true, float: true },
  { id: 'u8-bgr', swap: false, float: false },
];

// Per-block bit scores for one variant. Returns { scores: Uint8Array, rows, cols }.
function blockScores(px, width, height, channels, variant) {
  const R4 = (height >> 2) << 2, C4 = (width >> 2) << 2;
  const aRows = R4 >> 1, aCols = C4 >> 1;
  // U channel over the cropped area
  const U = new Float32Array(R4 * C4);
  const off = variant.float ? 0.5 : 128;
  for (let y = 0; y < R4; y++) {
    let p = y * width * channels, q = y * C4;
    for (let x = 0; x < C4; x++, p += channels, q++) {
      const r = px[p], g = px[p + 1], b = px[p + 2];
      // cv2 COLOR_BGR2YUV: the "B" slot is the 3rd channel of a BGR buffer. With swap the RGB buffer is read as BGR.
      const B = variant.swap ? r : b, R = variant.swap ? b : r;
      const Y = 0.299 * R + 0.587 * g + 0.114 * B;
      let u = 0.492 * (B - Y) + off;
      if (!variant.float) u = Math.min(255, Math.max(0, Math.round(u)));
      U[q] = u;
    }
  }
  // Haar approximation band (pywt 'haar': (a+b+c+d)/2)
  const A = new Float32Array(aRows * aCols);
  for (let i = 0; i < aRows; i++) {
    const r0 = 2 * i * C4, r1 = r0 + C4;
    for (let j = 0; j < aCols; j++) {
      const c = 2 * j;
      A[i * aCols + j] = (U[r0 + c] + U[r0 + c + 1] + U[r1 + c] + U[r1 + c + 1]) / 2;
    }
  }
  const rows = Math.floor(aRows / BLOCK), cols = Math.floor(aCols / BLOCK);
  const scores = new Uint8Array(rows * cols);
  for (let bi = 0; bi < rows; bi++) {
    for (let bj = 0; bj < cols; bj++) {
      let best = -1, bestVal = 0;
      for (let k = 1; k < 16; k++) {
        const v = Math.abs(A[(bi * BLOCK + (k >> 2)) * aCols + bj * BLOCK + (k & 3)]);
        if (v > best) { best = v; bestVal = v; }
      }
      scores[bi * cols + bj] = bestVal % SCALE > 0.5 * SCALE ? 1 : 0;
    }
  }
  return { scores, rows, cols };
}

function evaluate(scores, msg) {
  const L = msg.length;
  const sum = new Float64Array(L), cnt = new Uint32Array(L);
  for (let n = 0; n < scores.length; n++) { sum[n % L] += scores[n]; cnt[n % L]++; }
  let agree = 0;
  const decoded = new Array(L);
  for (let i = 0; i < L; i++) {
    decoded[i] = (sum[i] / cnt[i]) * 255 > 127 ? 1 : 0;
    agree += decoded[i] === msg[i];
  }
  return { accuracy: agree / L, decoded };
}

/**
 * Decode invisible-watermark from raw pixels (RGB or RGBA, row-major, 8-bit).
 * @returns {{detected:boolean, best:object, all:object[], heatmap?:{rows,cols,cell,data:Uint8Array}}}
 */
export function decodeImwm(px, width, height, channels = 4, { heatmap = true } = {}) {
  if (width * height < 256 * 256) return { detected: false, skipped: 'image smaller than 256x256' };
  const all = [];
  let best = null, bestScores = null;
  for (const variant of VARIANTS) {
    const bs = blockScores(px, width, height, channels, variant);
    for (const m of IMWM_MESSAGES) {
      const { accuracy, decoded } = evaluate(bs.scores, m.bits);
      const r = { message: m.id, label: m.label, variant: variant.id, accuracy, threshold: m.threshold, bits: m.bits.length,
        match: decoded.map((b, i) => (b === m.bits[i] ? '1' : '0')).join('') }; // per-bit agreement, in message order
      all.push(r);
      // rank by how far above its own threshold
      if (!best || accuracy - m.threshold > best.accuracy - best.threshold) { best = r; bestScores = bs; }
    }
    if (best && best.accuracy >= best.threshold && best.accuracy === 1) break; // perfect hit, stop early
  }
  const detected = best.accuracy >= best.threshold;
  const out = { detected, best, all };
  if (heatmap && detected) {
    // Per-block agreement with the expected bit: 1 = block carries the right bit.
    const msg = IMWM_MESSAGES.find((m) => m.id === best.message).bits;
    const data = new Uint8Array(bestScores.scores.length);
    for (let n = 0; n < data.length; n++) data[n] = bestScores.scores[n] === msg[n % msg.length] ? 1 : 0;
    out.heatmap = { rows: bestScores.rows, cols: bestScores.cols, cell: 8, data }; // each block = 8x8 image px
  }
  return out;
}
