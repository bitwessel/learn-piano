/**
 * Additive piano model for detector tests. Not meant to sound great — it is
 * meant to have the properties that make recognition hard: stiff-string
 * inharmonicity, a weak fundamental in the bass, bright attack that mellows
 * (upper partials decay faster), two-stage decay, beating unison strings and
 * a noisy hammer transient.
 */
import { dampFrom, gaussian, midiToHz, type Rng } from './dsp';

export interface SynthNoteOptions {
  /** 0..1; louder notes are also brighter. Default 0.7. */
  velocity?: number;
  /** Seconds the key stays down; omit to let the note ring (pedal). */
  hold?: number;
  /** Buffer length in seconds (default: hold + release, or 5 s). */
  seconds?: number;
  /** Detuning of the whole note in cents. */
  cents?: number;
  /** Multiplier on the register's nominal inharmonicity coefficient. Default 1. */
  inharmonicityScale?: number;
  /** Beat rate scale of the unison strings (0 = perfectly tuned unisons). Default 1. */
  beating?: number;
  /** Level of the hammer-noise transient relative to the tone (0 disables). Default 1. */
  transient?: number;
}

/** Nominal inharmonicity coefficient B by key (f_k = k·f0·√(1+B·k²)), after published grand-piano measurements. */
export function nominalInharmonicity(midi: number): number {
  return 1e-3 * 2 ** ((midi - 78) / 8) + 3e-4 * 2 ** (-(midi - 21) / 6);
}

export function synthNote(midi: number, sampleRate: number, rng: Rng, opts: SynthNoteOptions = {}): Float32Array {
  const velocity = opts.velocity ?? 0.7;
  const natural = opts.hold === undefined ? 5 : opts.hold + 0.4;
  const seconds = Math.min(opts.seconds ?? natural, natural);
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const f1 = midiToHz(midi) * 2 ** ((opts.cents ?? 0) / 1200);
  const B = nominalInharmonicity(midi) * (opts.inharmonicityScale ?? 1);
  const register = (midi - 21) / 87; // 0 bass … 1 treble

  // Spectral slope: bass tones carry many partials, treble tones few; soft playing is duller.
  const slope = 0.7 + 2.6 * register + 1.2 * (1 - velocity);
  const strike = 0.11 + 0.04 * rng(); // hammer position → comb in the partial amplitudes
  const soundboardCorner = 95; // Hz; below this the soundboard radiates poorly
  const strings = midi < 33 ? 1 : midi < 48 ? 2 : 3;
  const attack = 0.0015 + 0.004 * (1 - register);
  const kRise = Math.exp(-1 / (attack * sampleRate));
  const maxPartials = Math.min(40, Math.floor((0.45 * sampleRate) / f1));

  for (let k = 1; k <= maxPartials; k++) {
    const fk = k * f1 * Math.sqrt((1 + B * k * k) / (1 + B));
    if (fk > 0.45 * sampleRate) break;
    let amp = k ** -slope * (0.25 + Math.abs(Math.sin(Math.PI * k * strike)));
    amp *= 1 / Math.sqrt(1 + (soundboardCorner / fk) ** 4);
    if (amp < 1e-3) continue;
    // Decay rates in dB/s: prompt sound, then a slower aftersound ~12 dB down.
    const fast = (4 + 6 * (fk / 261.6) ** 0.7) * (0.8 + 0.4 * rng());
    const slow = fast / 4;
    const kFast = Math.exp((-fast * Math.LN10) / 20 / sampleRate);
    const kSlow = Math.exp((-slow * Math.LN10) / 20 / sampleRate);
    for (let s = 0; s < strings; s++) {
      const beat = s === 0 ? 0 : (opts.beating ?? 1) * (rng() - 0.5) * 1.6 * (0.5 + k * 0.15);
      const w = (2 * Math.PI * (fk + beat)) / sampleRate;
      const phase = 2 * Math.PI * rng();
      const a = (amp / strings) * (0.7 + 0.6 * rng());
      // Rotating phasor instead of Math.sin per sample: these loops dominate test time.
      const c = Math.cos(w);
      const d = Math.sin(w);
      let re = Math.cos(phase);
      let im = Math.sin(phase);
      let eFast = 0.75 * a;
      let eSlow = 0.25 * a;
      let fall = 1;
      for (let i = 0; i < n; i++) {
        out[i] += (1 - fall) * (eFast + eSlow) * im;
        const r = re * c - im * d;
        im = im * c + re * d;
        re = r;
        eFast *= kFast;
        eSlow *= kSlow;
        fall *= kRise;
      }
    }
  }

  // Hammer thump: a short burst of band-limited noise.
  const transient = (opts.transient ?? 1) * 0.12 * (0.5 + velocity);
  if (transient > 0) {
    let lp = 0;
    let hp = 0;
    const len = Math.min(n, Math.round(0.06 * sampleRate));
    for (let i = 0; i < len; i++) {
      const w = gaussian(rng);
      lp += 0.25 * (w - lp);
      hp += 0.01 * (lp - hp);
      out[i] += transient * (lp - hp) * Math.exp(-i / (0.012 * sampleRate));
    }
  }

  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  const gain = peak > 0 ? 1 / peak : 0;
  for (let i = 0; i < n; i++) out[i] *= gain;
  if (opts.hold !== undefined) dampFrom(out, Math.round(opts.hold * sampleRate), sampleRate, 0.055 - 0.03 * register);
  return out;
}
