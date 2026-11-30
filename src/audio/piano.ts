import type { Piano } from '../types';
import { getAudioContext } from './context';

const LOWEST = 21; // A0
const HIGHEST = 108; // C8
const SAMPLE_SPACING = 3; // one sample every minor third
const SAMPLE_COUNT = (HIGHEST - LOWEST) / SAMPLE_SPACING + 1;
const PITCH_NAMES: Record<number, string> = { 0: 'C', 3: 'Ds', 6: 'Fs', 9: 'A' };

const DEFAULT_VELOCITY = 0.75;
/** Tuned together with the limiter: one mezzo-forte note peaks near −15 dBFS, a ten-note fortissimo chord near −3 dBFS. */
const MASTER_GAIN = 1;
/** Time constant for cutting a voice that is re-struck or stopped (inaudible as a click, too short to smear). */
const CHOKE_TAU = 0.012;
/**
 * A struck string always sounds briefly, however fast the key comes back up.
 * Also covers note-on/off pairs that land on the same audio-clock tick.
 */
const MIN_SOUND = 0.04;
/** How many time constants a released voice keeps running before its source is stopped (≈ −60 dB). */
const TAIL_TAUS = 7;

interface Sample {
  buffer: AudioBuffer;
  /** Seconds to skip at the start of the buffer (see findOnset). */
  onset: number;
}

interface Voice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  start: number;
  /** Context time at which the release began/will begin, or null while the key is down. */
  releaseAt: number | null;
}

function sampleName(index: number): string {
  const midi = LOWEST + index * SAMPLE_SPACING;
  return `${PITCH_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

/**
 * The recordings start with 5–15 ms of silence and faint key noise before the
 * hammer hits the string. Skipping that keeps key → sound latency minimal.
 */
function findOnset(buffer: AudioBuffer): number {
  const data = buffer.getChannelData(0);
  const limit = Math.min(data.length, Math.floor(buffer.sampleRate * 0.1));
  let peak = 0;
  for (let i = 0; i < limit; i++) peak = Math.max(peak, Math.abs(data[i]));
  const threshold = peak * 0.02;
  for (let i = 0; i < limit; i++) {
    if (Math.abs(data[i]) > threshold) return Math.max(0, i / buffer.sampleRate - 0.001);
  }
  return 0;
}

/** Dampers stop bass strings more slowly than treble ones: ≈250 ms at A0 down to ≈120 ms at C8. */
function releaseTau(midi: number): number {
  const position = (Math.min(HIGHEST, Math.max(LOWEST, midi)) - LOWEST) / (HIGHEST - LOWEST);
  const releaseSeconds = 0.25 - 0.13 * position;
  return releaseSeconds / 4.6; // −40 dB after `releaseSeconds`
}

/** Sampled grand piano: nearest sample of a minor-third grid, pitch-shifted by playback rate. */
export class SamplePiano implements Piano {
  private readonly ctx: BaseAudioContext;
  private readonly baseUrl: string;
  private readonly output: GainNode;
  private readonly samples: (Sample | undefined)[] = new Array(SAMPLE_COUNT);
  private readonly voices = new Map<number, Set<Voice>>();
  private loading: Promise<void> | null = null;
  private loaded = false;

  constructor(ctx?: BaseAudioContext, destination?: AudioNode, baseUrl?: string) {
    this.ctx = ctx ?? getAudioContext();
    this.baseUrl = baseUrl ?? `${import.meta.env.BASE_URL}samples/piano/`;

    // Full chords sum well above a single note; the compressor only catches
    // those peaks and leaves normal playing untouched.
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -12;
    limiter.knee.value = 10;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.2;
    this.output = this.ctx.createGain();
    this.output.gain.value = MASTER_GAIN;
    this.output.connect(limiter).connect(destination ?? this.ctx.destination);
  }

  get ready(): boolean {
    return this.loaded;
  }

  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    return (this.loading ??= this.loadMissing().finally(() => {
      this.loading = null;
    }));
  }

  /** A failed load can be retried: samples that already decoded are kept. */
  private async loadMissing(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from({ length: SAMPLE_COUNT }, async (_, index) => {
        if (this.samples[index]) return;
        const url = `${this.baseUrl}${sampleName(index)}.mp3`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
        const buffer = await this.ctx.decodeAudioData(await response.arrayBuffer());
        this.samples[index] = { buffer, onset: findOnset(buffer) };
      }),
    );
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0) {
      const reason = (failed[0] as PromiseRejectedResult).reason;
      const detail = reason instanceof Error ? reason.message : String(reason);
      throw new Error(`Could not load the piano sound (${failed.length} of ${SAMPLE_COUNT} samples failed: ${detail}).`);
    }
    this.loaded = true;
  }

  noteOn(midi: number, velocity: number = DEFAULT_VELOCITY, when?: number): void {
    this.strike(midi, velocity, when);
  }

  noteOff(midi: number, when?: number): void {
    const at = this.at(when);
    this.voices.get(midi)?.forEach((voice) => {
      if (voice.releaseAt !== null || voice.start > at) return;
      this.release(voice, Math.max(at, voice.start + MIN_SOUND), releaseTau(midi));
    });
  }

  play(midi: number, duration: number, velocity: number = DEFAULT_VELOCITY, when?: number): void {
    // Bound to its own voice, so overlapping scheduled notes of the same pitch can't release each other.
    const voice = this.strike(midi, velocity, when);
    if (voice) this.release(voice, voice.start + Math.max(MIN_SOUND, duration), releaseTau(midi));
  }

  /** Silences everything, including notes scheduled for the future. */
  stopAll(): void {
    const now = this.ctx.currentTime;
    for (const set of this.voices.values()) {
      for (const voice of set) this.release(voice, now, CHOKE_TAU);
    }
  }

  private at(when: number | undefined): number {
    return Math.max(when ?? 0, this.ctx.currentTime);
  }

  private strike(midi: number, velocity: number, when: number | undefined): Voice | null {
    if (!Number.isFinite(midi) || !(velocity > 0)) return null;
    const index = Math.min(SAMPLE_COUNT - 1, Math.max(0, Math.round((midi - LOWEST) / SAMPLE_SPACING)));
    const sample = this.samples[index];
    if (!sample) return null;

    const start = this.at(when);
    let set = this.voices.get(midi);
    if (!set) this.voices.set(midi, (set = new Set()));
    // The same string can't sound twice: the new hammer blow replaces the old tone.
    for (const old of set) {
      if (old.start <= start && (old.releaseAt === null || old.releaseAt > start)) this.release(old, start, CHOKE_TAU);
    }

    const source = this.ctx.createBufferSource();
    source.buffer = sample.buffer;
    source.playbackRate.value = 2 ** ((midi - (LOWEST + index * SAMPLE_SPACING)) / 12);
    const gain = this.ctx.createGain();
    // Roughly square-law: half velocity ≈ −11 dB, with a floor so the softest touch is still audible.
    gain.gain.value = 0.04 + 0.96 * Math.min(1, velocity) ** 1.8;
    source.connect(gain).connect(this.output);

    const voice: Voice = { source, gain, start, releaseAt: null };
    const voices = set;
    voices.add(voice);
    source.onended = () => {
      gain.disconnect();
      voices.delete(voice);
    };
    source.start(start, sample.onset);
    return voice;
  }

  private release(voice: Voice, at: number, tau: number): void {
    if (voice.releaseAt !== null && voice.releaseAt <= at) return;
    voice.releaseAt = at;
    if (at <= voice.start) {
      // Cancelled before it ever sounded.
      voice.gain.gain.cancelScheduledValues(0);
      voice.gain.gain.value = 0;
      voice.source.stop(voice.start);
      return;
    }
    voice.gain.gain.cancelScheduledValues(at);
    voice.gain.gain.setTargetAtTime(0, at, tau);
    voice.source.stop(at + tau * TAIL_TAUS);
  }
}

let shared: SamplePiano | null = null;

/** The app-wide piano on the shared AudioContext. */
export function getPiano(): SamplePiano {
  return (shared ??= new SamplePiano());
}
