/**
 * Real piano tones for tests: the vendored Salamander samples (one every minor
 * third), decoded once with ffmpeg into a raw float cache and pitch-shifted by
 * resampling. `loadSampleBank()` returns null when ffmpeg or the samples are
 * unavailable, so suites can skip cleanly.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dampFrom, resample } from './dsp';

const SAMPLE_DIR = fileURLToPath(new URL('../../public/samples/piano', import.meta.url));
const CACHE_DIR = process.env.PIANO_PCM_CACHE ?? join(tmpdir(), 'learn-piano-pcm-cache-v1');
const SOURCE_RATE = 44100;
const SECONDS = 7;
const NAMES: Record<number, string> = { 0: 'C', 3: 'Ds', 6: 'Fs', 9: 'A' };

export interface NoteRenderOptions {
  /** Seconds the key stays down; the damper falls afterwards. Omit to let the note ring (pedal). */
  hold?: number;
  /** Length of the returned buffer in seconds (default: until the tone has died or 6 s). */
  seconds?: number;
  /** Extra detuning in cents. */
  cents?: number;
}

export interface SampleBank {
  /** Renders one note at unit velocity, attack at sample 0. */
  render(midi: number, sampleRate: number, opts?: NoteRenderOptions): Float32Array;
}

function sampleMidis(): number[] {
  const out: number[] = [];
  for (let m = 21; m <= 108; m += 3) out.push(m);
  return out;
}

function decode(midi: number): Float32Array | null {
  const name = `${NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
  const raw = join(CACHE_DIR, `${name}.f32`);
  if (!existsSync(raw)) {
    const mp3 = join(SAMPLE_DIR, `${name}.mp3`);
    if (!existsSync(mp3)) return null;
    mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = `${raw}.${process.pid}.tmp`;
    const res = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-y', '-i', mp3, '-t', String(SECONDS), '-ac', '1', '-ar', String(SOURCE_RATE), '-f', 'f32le', tmp],
      { stdio: 'ignore' },
    );
    if (res.error || res.status !== 0 || !existsSync(tmp)) return null;
    renameSync(tmp, raw); // atomic: parallel test workers may decode the same file
  }
  const buf = readFileSync(raw);
  const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)).slice();
  // Skip encoder padding so the attack sits at sample 0, and normalise the peak.
  let onset = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak === 0) return null;
  while (onset < pcm.length && Math.abs(pcm[onset]) < 0.01 * peak) onset++;
  const out = pcm.subarray(Math.max(0, onset - 32));
  for (let i = 0; i < out.length; i++) out[i] /= peak;
  return out;
}

let bank: SampleBank | null | undefined;

export function loadSampleBank(): SampleBank | null {
  if (bank !== undefined) return bank;
  const sources = new Map<number, Float32Array>();
  for (const m of sampleMidis()) {
    const pcm = decode(m);
    if (!pcm) return (bank = null);
    sources.set(m, pcm);
  }
  bank = {
    render(midi, sampleRate, opts = {}) {
      const base = Math.min(108, Math.max(21, 21 + Math.round((midi - 21) / 3) * 3));
      const src = sources.get(base)!;
      const ratio = (SOURCE_RATE / sampleRate) * 2 ** ((midi - base + (opts.cents ?? 0) / 100) / 12);
      const tau = 0.055 - 0.03 * ((midi - 21) / 87); // damper: slower in the bass
      const natural = opts.hold === undefined ? 6 : opts.hold + tau * 8;
      const seconds = Math.min(opts.seconds ?? natural, natural);
      const out = resample(src, ratio, Math.round(seconds * sampleRate));
      if (opts.hold !== undefined) dampFrom(out, Math.round(opts.hold * sampleRate), sampleRate, tau);
      return out;
    },
  };
  return bank;
}
