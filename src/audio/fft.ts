/**
 * Real-input FFT (power-of-two sizes) computed through a half-size complex
 * FFT, which is about twice as fast as feeding a full complex transform with a
 * zero imaginary part. Tables are precomputed per size; `forward` allocates nothing.
 */
export class RealFFT {
  readonly size: number;
  private readonly half: number;
  private readonly rev: Uint32Array;
  private readonly cos: Float32Array; // twiddles of the half-size complex FFT
  private readonly sin: Float32Array;
  private readonly postCos: Float32Array; // e^(-2πik/size) for the real/complex unpacking step
  private readonly postSin: Float32Array;
  private readonly zr: Float32Array;
  private readonly zi: Float32Array;

  constructor(size: number) {
    if (size < 4 || (size & (size - 1)) !== 0) throw new Error(`FFT size must be a power of two ≥ 4, got ${size}`);
    this.size = size;
    const half = (this.half = size >> 1);
    const bits = Math.log2(half);
    this.rev = new Uint32Array(half);
    for (let i = 0; i < half; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float32Array(half >> 1);
    this.sin = new Float32Array(half >> 1);
    for (let i = 0; i < half >> 1; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / half);
      this.sin[i] = Math.sin((2 * Math.PI * i) / half);
    }
    this.postCos = new Float32Array(half + 1);
    this.postSin = new Float32Array(half + 1);
    for (let k = 0; k <= half; k++) {
      this.postCos[k] = Math.cos((2 * Math.PI * k) / size);
      this.postSin[k] = Math.sin((2 * Math.PI * k) / size);
    }
    this.zr = new Float32Array(half);
    this.zi = new Float32Array(half);
  }

  /**
   * Transform `input[offset … offset+size)` multiplied by `window` (if given).
   * Writes bins 0 … `bins-1` (default size/2+1) to `re`/`im`, unnormalised.
   */
  forward(
    input: Float32Array,
    offset: number,
    window: Float32Array | null,
    re: Float32Array,
    im: Float32Array,
    bins = this.half + 1,
  ): void {
    const { half, rev, cos, sin, zr, zi } = this;
    if (window) {
      for (let i = 0; i < half; i++) {
        const j = rev[i];
        zr[j] = input[offset + 2 * i] * window[2 * i];
        zi[j] = input[offset + 2 * i + 1] * window[2 * i + 1];
      }
    } else {
      for (let i = 0; i < half; i++) {
        const j = rev[i];
        zr[j] = input[offset + 2 * i];
        zi[j] = input[offset + 2 * i + 1];
      }
    }

    for (let len = 2; len <= half; len <<= 1) {
      const step = half / len;
      const h = len >> 1;
      for (let start = 0; start < half; start += len) {
        for (let j = 0, t = 0; j < h; j++, t += step) {
          const wr = cos[t];
          const wi = -sin[t];
          const a = start + j;
          const b = a + h;
          const xr = zr[b] * wr - zi[b] * wi;
          const xi = zr[b] * wi + zi[b] * wr;
          zr[b] = zr[a] - xr;
          zi[b] = zi[a] - xi;
          zr[a] += xr;
          zi[a] += xi;
        }
      }
    }

    // X[k] = (Z[k] + conj(Z[half-k]))/2 − i·e^(−2πik/size)·(Z[k] − conj(Z[half-k]))/2
    const n = Math.min(bins, half + 1);
    const { postCos, postSin } = this;
    for (let k = 0; k < n; k++) {
      const a = k === half ? 0 : k;
      const b = k === 0 ? 0 : half - k;
      const er = 0.5 * (zr[a] + zr[b]);
      const ei = 0.5 * (zi[a] - zi[b]);
      const or = 0.5 * (zr[a] - zr[b]);
      const oi = 0.5 * (zi[a] + zi[b]);
      // −i·(c − i·s)·(or + i·oi) = (c·oi − s·or) − i·(c·or + s·oi)
      const c = postCos[k];
      const s = postSin[k];
      re[k] = er + c * oi - s * or;
      im[k] = ei - c * or - s * oi;
    }
  }
}

export function hannWindow(size: number): Float32Array {
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}
