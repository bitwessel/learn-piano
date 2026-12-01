/** Small signal utilities for building test audio. Everything is deterministic (seeded RNG). */

export type Rng = () => number;

export function makeRng(seed: number): Rng {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rng: Rng): number {
  const u = Math.max(rng(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

export const midiToHz = (midi: number, a4 = 440): number => a4 * 2 ** ((midi - 69) / 12);
export const dbToGain = (db: number): number => 10 ** (db / 20);

/** Adds `src * gain` into `dst` starting at sample `at` (clipped to dst). */
export function mixInto(dst: Float32Array, src: Float32Array, at: number, gain = 1): void {
  const start = Math.max(0, -at);
  const end = Math.min(src.length, dst.length - at);
  for (let i = start; i < end; i++) dst[at + i] += src[i] * gain;
}

export function scale(x: Float32Array, gain: number): Float32Array {
  for (let i = 0; i < x.length; i++) x[i] *= gain;
  return x;
}

/** Pink-ish room noise (white through a one-pole low-pass mixed with white). */
export function addRoomNoise(x: Float32Array, noiseRms: number, rng: Rng): Float32Array {
  let lp = 0;
  for (let i = 0; i < x.length; i++) {
    const w = gaussian(rng);
    lp += 0.02 * (w - lp);
    x[i] += noiseRms * (0.45 * w + 5.5 * lp);
  }
  return x;
}

/** In-place RBJ biquad. */
function biquad(x: Float32Array, b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Float32Array {
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = nb0 * xi + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = y;
    x[i] = y;
  }
  return x;
}

/** 2nd-order Butterworth high-pass — a rough model of a small phone microphone's bass roll-off. */
/**
 * Fast automatic level control, as phones apply to their microphones: an envelope follower
 * (attack/release in seconds) pulls everything above `thresholdDb` down by `ratio`. It blunts the
 * attack of each note — the jump in level that onset detection looks for.
 */
export function compress(x: Float32Array, sampleRate: number, thresholdDb: number, ratio: number, attack = 0.004, release = 0.25): Float32Array {
  const a = Math.exp(-1 / (attack * sampleRate));
  const r = Math.exp(-1 / (release * sampleRate));
  let env = 0;
  for (let i = 0; i < x.length; i++) {
    const v = Math.abs(x[i]);
    env = v > env ? a * env + (1 - a) * v : r * env + (1 - r) * v;
    const db = 20 * Math.log10(env + 1e-9);
    if (db > thresholdDb) x[i] *= 10 ** (((thresholdDb - db) * (1 - 1 / ratio)) / 20);
  }
  return x;
}

/** A small loudspeaker's resonance: a peaking boost of `gainDb` around `hz` (RBJ biquad). */
export function peaking(x: Float32Array, sampleRate: number, hz: number, q: number, gainDb: number): Float32Array {
  const A = 10 ** (gainDb / 40);
  const w = (2 * Math.PI * hz) / sampleRate;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha / A;
  const b0 = (1 + alpha * A) / a0, b1 = (-2 * Math.cos(w)) / a0, b2 = (1 - alpha * A) / a0;
  const a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - alpha / A) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
    x[i] = y;
  }
  return x;
}

export function highPass(x: Float32Array, sampleRate: number, cutoffHz: number): Float32Array {
  const w = (2 * Math.PI * cutoffHz) / sampleRate;
  const c = Math.cos(w);
  const alpha = Math.sin(w) / Math.SQRT2;
  return biquad(x, (1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
}

/** Sparse early-reflection/reverb tail: `taps` random echoes decaying to −60 dB at `rt60` seconds. */
export function addRoom(x: Float32Array, sampleRate: number, rt60: number, wet: number, rng: Rng, taps = 48): Float32Array {
  const dry = x.slice();
  for (let t = 0; t < taps; t++) {
    const delay = 0.004 + rng() * rt60 * 0.8;
    const g = wet * (rng() < 0.5 ? -1 : 1) * 10 ** ((-3 * delay) / rt60) * (2 / Math.sqrt(taps));
    mixInto(x, dry, Math.round(delay * sampleRate), g);
  }
  return x;
}

/** Cubic (Catmull-Rom) resampling: output sample i reads input position i*ratio. */
export function resample(src: Float32Array, ratio: number, outLength?: number): Float32Array {
  const n = Math.min(outLength ?? Infinity, Math.floor((src.length - 3) / ratio));
  const out = new Float32Array(Math.max(0, n));
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const j = Math.floor(pos);
    const f = pos - j;
    const p0 = src[j > 0 ? j - 1 : 0];
    const p1 = src[j];
    const p2 = src[j + 1];
    const p3 = src[j + 2];
    out[i] = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
  }
  return out;
}

/** Fades `x` out exponentially from sample `from` with time constant `tau` seconds (a damper falling on the strings). */
export function dampFrom(x: Float32Array, from: number, sampleRate: number, tau: number): Float32Array {
  const k = Math.exp(-1 / (tau * sampleRate));
  let g = 1;
  for (let i = Math.max(0, from); i < x.length; i++) {
    g *= k;
    x[i] *= g;
    if (g < 1e-5) {
      x.fill(0, i);
      break;
    }
  }
  return x;
}
