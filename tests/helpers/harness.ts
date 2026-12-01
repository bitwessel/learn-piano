/**
 * Offline wait-mode simulation: renders a performance to audio, pushes it
 * through a simulated phone microphone, then feeds the detector the way
 * MicInput does (latest `frameSize` samples on a jittery ~20 ms timer) while
 * arming the steps like the practice session does.
 */
import { NoteDetector, type DetectorOptions, type DetectorTrace } from '../../src/audio/detector';
import { addRoom, addRoomNoise, compress, dbToGain, highPass, makeRng, mixInto, peaking, scale, type Rng } from './dsp';

export interface Strike {
  time: number;
  midi: number;
  /** 0..1, default 0.7 */
  velocity?: number;
  /** Seconds the key is held; undefined = rings on (sustain pedal). */
  hold?: number;
  cents?: number;
}

export type NoteRenderer = (
  midi: number,
  sampleRate: number,
  opts: { velocity: number; hold?: number; cents?: number; seconds: number },
) => Float32Array;

export const velocityGain = (velocity: number): number => 0.3 * velocity ** 1.5;

export function renderStrikes(strikes: Strike[], sampleRate: number, seconds: number, render: NoteRenderer): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (const s of strikes) {
    const velocity = s.velocity ?? 0.7;
    const at = Math.round(s.time * sampleRate);
    const note = render(s.midi, sampleRate, { velocity, hold: s.hold, cents: s.cents, seconds: seconds - s.time });
    mixInto(out, note, at, velocityGain(velocity));
  }
  return out;
}

export interface MicModel {
  /** Overall gain in dB (distance / input sensitivity). */
  gainDb?: number;
  /** Small-microphone bass roll-off corner. */
  highPassHz?: number;
  /** Room noise RMS in dBFS, added after the gain. */
  noiseDb?: number;
  room?: { rt60: number; wet: number };
  /** Loudspeaker resonances (small keyboard speakers): peaking boosts. */
  speaker?: { hz: number; q: number; gainDb: number }[];
  /** Automatic level control of the phone (see `compress`). */
  agc?: { thresholdDb: number; ratio: number; attack?: number; release?: number };
  seed?: number;
}

export function applyMic(x: Float32Array, sampleRate: number, mic: MicModel = {}): Float32Array {
  const rng: Rng = makeRng(mic.seed ?? 1);
  for (const s of mic.speaker ?? []) peaking(x, sampleRate, s.hz, s.q, s.gainDb);
  if (mic.room) addRoom(x, sampleRate, mic.room.rt60, mic.room.wet, rng);
  if (mic.highPassHz) highPass(x, sampleRate, mic.highPassHz);
  if (mic.gainDb) scale(x, dbToGain(mic.gainDb));
  if (mic.noiseDb !== undefined) addRoomNoise(x, dbToGain(mic.noiseDb), rng);
  if (mic.agc) compress(x, sampleRate, mic.agc.thresholdDb, mic.agc.ratio, mic.agc.attack, mic.agc.release);
  return x;
}

export interface StepSpec {
  notes: number[];
  /** When the player correctly strikes this step. Omit when the step must never complete. */
  strikeTime?: number;
  /** Later attempts at the same step (the player strikes again because the app did not advance). */
  retryTimes?: number[];
}

export interface StepOutcome {
  index: number;
  notes: number[];
  strikeTime?: number;
  armedAt: number;
  completedAt: number | null;
  /** hit: completed after its strike · early: completed before it (false accept) · miss · quiet: correctly never completed · false: completed without a strike */
  kind: 'hit' | 'early' | 'miss' | 'quiet' | 'false';
  latency: number | null;
  /** Which strike of the step (1 = first) was the last one before it completed. */
  attempt: number | null;
  hits: { midi: number; time: number }[];
}

export interface RunOptions {
  detector?: Partial<DetectorOptions>;
  /** Timer period and ± jitter in seconds. */
  tick?: number;
  jitter?: number;
  /** When the first step is armed. */
  armAt?: number;
  /** A step not completed this long after its strike counts as missed and the next step is armed. */
  deadline?: number;
  seed?: number;
  trace?: (t: DetectorTrace & { step: number }) => void;
}

export interface RunResult {
  outcomes: StepOutcome[];
  heard: { time: number; notes: number[] }[];
  detector: NoteDetector;
  /** Wall-clock milliseconds per analysed second of audio. */
  cpuMsPerSecond: number;
}

export function runWaitMode(audio: Float32Array, sampleRate: number, steps: StepSpec[], opts: RunOptions = {}): RunResult {
  const rng = makeRng(opts.seed ?? 7);
  const tick = opts.tick ?? 0.02;
  const jitter = opts.jitter ?? 0.006;
  const deadline = opts.deadline ?? 0.45;
  let current = -1;
  const detector = new NoteDetector(sampleRate, {
    ...opts.detector,
    trace: opts.trace ? (t: DetectorTrace) => opts.trace!({ ...t, step: current }) : undefined,
  });
  const frame = detector.frameSize;
  const padded = new Float32Array(frame + audio.length);
  padded.set(audio, frame);

  const outcomes: StepOutcome[] = [];
  const heard: RunResult['heard'] = [];
  const duration = audio.length / sampleRate;
  const armAt = opts.armAt ?? 0;
  let t = 0;

  const arm = (index: number, time: number) => {
    current = index;
    if (index >= steps.length) {
      detector.arm(null, time);
      return;
    }
    const s = steps[index];
    outcomes.push({
      index,
      notes: s.notes,
      strikeTime: s.strikeTime,
      armedAt: time,
      completedAt: null,
      kind: s.strikeTime === undefined ? 'quiet' : 'miss',
      latency: null,
      attempt: null,
      hits: [],
    });
    detector.arm(s.notes, time);
  };

  const started = performance.now();
  while (t < duration) {
    t += tick + (rng() * 2 - 1) * jitter;
    // The audio thread advances in 128-sample quanta.
    const end = Math.min(audio.length, Math.round((t * sampleRate) / 128) * 128);
    const time = end / sampleRate;
    if (current < 0 && time >= armAt) arm(0, time);
    const res = detector.process(padded.subarray(end, end + frame), time);
    if (res.heard.length) heard.push({ time, notes: res.heard });
    const o = outcomes[outcomes.length - 1];
    if (!o || current >= steps.length) continue;
    for (const midi of res.hits) o.hits.push({ midi, time });
    if (res.complete) {
      o.completedAt = time;
      if (o.strikeTime === undefined) o.kind = 'false';
      else if (time < o.strikeTime + 0.005) o.kind = 'early';
      else {
        o.kind = 'hit';
        const attempts = [o.strikeTime, ...(steps[current].retryTimes ?? [])].filter((t) => t + 0.005 <= time);
        o.attempt = attempts.length;
        o.latency = time - attempts[attempts.length - 1];
      }
      arm(current + 1, time);
    } else if (o.strikeTime !== undefined && time > Math.max(o.strikeTime, ...(steps[current].retryTimes ?? [])) + deadline) {
      arm(current + 1, time);
    }
  }
  const cpuMsPerSecond = (performance.now() - started) / duration;
  return { outcomes, heard, detector, cpuMsPerSecond };
}

/* ───────────────────────── statistics ───────────────────────── */

export function percentile(values: number[], p: number): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export class Tally {
  private rows = new Map<string, { n: number; ok: number; latencies: number[]; failures: string[] }>();
  /** Steps that must stay quiet (scored) and how many of them completed anyway. */
  quietSteps = 0;
  falseAccepts = 0;
  /** Steps that completed before their own strike — a false accept inside a positive sequence. */
  early = 0;

  private row(name: string) {
    let r = this.rows.get(name);
    if (!r) this.rows.set(name, (r = { n: 0, ok: 0, latencies: [], failures: [] }));
    return r;
  }

  /** `ok` = the step behaved as it should; latency in seconds for recognised strikes. */
  add(name: string, ok: boolean, latency?: number | null, failure?: string): void {
    const r = this.row(name);
    r.n++;
    if (ok) r.ok++;
    else if (failure) r.failures.push(failure);
    if (ok && latency != null) r.latencies.push(latency);
  }

  /**
   * Positive families: every step should be hit. Negative families (`negative`): only the steps
   * that must stay quiet are scored; their set-up strikes go to a separate "(setup)" row.
   * `count` = false keeps the steps out of the false-accept totals (cases that are ambiguous by design).
   */
  addOutcomes(name: string, outcomes: StepOutcome[], describe = '', negative = false, count = true): void {
    for (const o of outcomes) {
      if (o.strikeTime === undefined) {
        this.add(name, o.kind === 'quiet', null, `${describe} step ${o.index} [${o.notes}] false accept at ${o.completedAt?.toFixed(3)}`);
        if (count) {
          this.quietSteps++;
          if (o.kind === 'false') this.falseAccepts++;
        }
      } else {
        this.add(negative ? `(setup) ${name}` : name, o.kind === 'hit', o.latency, `${describe} step ${o.index} [${o.notes}] ${o.kind}`);
        if (o.kind === 'early') this.early++;
      }
    }
  }

  /** Recall and latencies over all rows whose name passes `filter`. */
  summary(filter: (name: string) => boolean): { n: number; ok: number; rate: number; p50: number; p95: number } {
    let n = 0;
    let ok = 0;
    const latencies: number[] = [];
    for (const [name, r] of this.rows) {
      if (!filter(name)) continue;
      n += r.n;
      ok += r.ok;
      latencies.push(...r.latencies);
    }
    return { n, ok, rate: n ? ok / n : Number.NaN, p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) };
  }

  failures(name: string): string[] {
    return this.rows.get(name)?.failures ?? [];
  }

  names(): string[] {
    return [...this.rows.keys()];
  }

  table(title: string): string {
    const lines = [`\n${title}`, `${'case'.padEnd(46)} ${'n'.padStart(5)} ${'ok'.padStart(5)} ${'rate'.padStart(7)} ${'p50 ms'.padStart(7)} ${'p95 ms'.padStart(7)}`];
    for (const [name, r] of this.rows) {
      const ms = (p: number) => (r.latencies.length ? (percentile(r.latencies, p) * 1000).toFixed(0) : '–');
      lines.push(
        `${name.padEnd(46)} ${String(r.n).padStart(5)} ${String(r.ok).padStart(5)} ${((100 * r.ok) / Math.max(1, r.n)).toFixed(1).padStart(6)}% ${ms(0.5).padStart(7)} ${ms(0.95).padStart(7)}`,
      );
    }
    return lines.join('\n');
  }
}
