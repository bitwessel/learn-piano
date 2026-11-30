import { describe, expect, it } from 'vitest';
import { RealFFT, hannWindow } from '../src/audio/fft';
import { gaussian, makeRng } from './helpers/dsp';

describe('RealFFT', () => {
  it('matches a direct DFT', () => {
    const n = 64;
    const rng = makeRng(3);
    const x = Float32Array.from({ length: n + 5 }, () => gaussian(rng));
    const re = new Float32Array(n / 2 + 1);
    const im = new Float32Array(n / 2 + 1);
    new RealFFT(n).forward(x, 5, null, re, im);
    for (let k = 0; k <= n / 2; k++) {
      let r = 0;
      let i = 0;
      for (let t = 0; t < n; t++) {
        r += x[5 + t] * Math.cos((2 * Math.PI * k * t) / n);
        i -= x[5 + t] * Math.sin((2 * Math.PI * k * t) / n);
      }
      expect(re[k]).toBeCloseTo(r, 3);
      expect(im[k]).toBeCloseTo(i, 3);
    }
  });

  it('applies the window and can stop at a bin limit', () => {
    const n = 1024;
    const w = hannWindow(n);
    const x = Float32Array.from({ length: n }, (_, t) => Math.cos((2 * Math.PI * 100 * t) / n));
    const re = new Float32Array(200).fill(7);
    const im = new Float32Array(200).fill(7);
    new RealFFT(n).forward(x, 0, w, re, im, 150);
    expect(Math.hypot(re[100], im[100])).toBeCloseTo(n / 4, 1); // amplitude · Σwindow / 2
    expect(Math.hypot(re[101], im[101])).toBeCloseTo(n / 8, 1); // Hann main lobe: −6 dB one bin away
    expect(Math.hypot(re[110], im[110])).toBeLessThan(1e-2);
    expect(re[150]).toBe(7); // untouched beyond the requested bins
  });

  it('rejects sizes that are not powers of two', () => {
    expect(() => new RealFFT(1000)).toThrow();
  });
});
