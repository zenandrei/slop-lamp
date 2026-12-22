// Meta Video Seal 1.0 detector — runtime-agnostic helpers (onnxruntime-node or onnxruntime-web).
// Model: extension/models/videoseal_detector.int8.onnx, input "image" [N,3,256,256] RGB in [0,1],
// output "preds" [N,257]: [0] detection logit (unused by Meta), [1..256] message bit logits.
//
// Blind detection (no known message): watermarked frames give large, confident bit logits
// (mean |logit| ~ 10 on our samples) while clean frames hover near 0 (~0.1–0.6).
// Calibrated in tests/videoseal-calibrate.mjs.

export const VS_SIZE = 256;
export const VS_THRESHOLD = 2.5; // mean |logit| above this = watermark present

/** RGBA or RGB pixels already resized to 256x256 -> Float32Array NCHW in [0,1]. */
export function toTensorData(px, channels = 4) {
  const n = VS_SIZE * VS_SIZE;
  const out = new Float32Array(3 * n);
  for (let i = 0, p = 0; i < n; i++, p += channels) {
    out[i] = px[p] / 255;
    out[n + i] = px[p + 1] / 255;
    out[2 * n + i] = px[p + 2] / 255;
  }
  return out;
}

/** Score one frame's logits (Float32Array of 257). */
export function scoreLogits(logits) {
  let s = 0;
  for (let i = 1; i < logits.length; i++) s += Math.abs(logits[i]);
  const meanAbs = s / (logits.length - 1);
  return { meanAbs, detected: meanAbs > VS_THRESHOLD };
}

/** Aggregate several frames: average logits, then decode the 256-bit message as hex. */
export function aggregate(frames /* Float32Array[] of 257 */) {
  const k = frames[0].length - 1;
  const avg = new Float32Array(k);
  for (const f of frames) for (let i = 0; i < k; i++) avg[i] += f[i + 1] / frames.length;
  let hex = '';
  for (let i = 0; i < k; i += 4) {
    let nib = 0;
    for (let j = 0; j < 4; j++) nib = (nib << 1) | (avg[i + j] > 0 ? 1 : 0);
    hex += nib.toString(16);
  }
  const perFrame = frames.map(scoreLogits);
  const meanAbs = perFrame.reduce((a, b) => a + b.meanAbs, 0) / perFrame.length;
  // Consistency: fraction of bits whose sign agrees across all frames
  let consistent = 0;
  for (let i = 0; i < k; i++) {
    const s = Math.sign(frames[0][i + 1]);
    if (frames.every((f) => Math.sign(f[i + 1]) === s)) consistent++;
  }
  return { detected: meanAbs > VS_THRESHOLD, meanAbs, perFrame: perFrame.map((p) => +p.meanAbs.toFixed(2)), consistency: consistent / k, message: hex };
}
