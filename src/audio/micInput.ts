/**
 * Microphone note source: getUserMedia → AnalyserNode (time-domain samples only,
 * never routed to the speakers) → NoteDetector, polled on a timer so that it
 * keeps working while rendering stalls.
 */
import type { MicSensitivity, NoteSource, NoteSourceEvents } from '../types';
import { Emitter } from '../util/emitter';
import { getAudioContext, resumeAudio } from './context';
import { NoteDetector } from './detector';

const POLL_MS = 20;
const UI_UPDATES_PER_SECOND = 15;

/** Voice-call processing ruins piano tones (it gates, ducks and filters them), so all of it is switched off. */
const RAW_AUDIO: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
};

function describeError(err: unknown): string {
  const name = err instanceof DOMException || err instanceof Error ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Microphone access was denied. Allow the microphone for this site in your browser and try again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Connect one and try again.';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'The microphone could not be started. It may be in use by another application.';
    default:
      return `The microphone could not be started${err instanceof Error && err.message ? `: ${err.message}` : '.'}`;
  }
}

export class MicInput extends Emitter<NoteSourceEvents> implements NoteSource {
  readonly id = 'mic' as const;

  /** False where the browser offers no microphone capture at all (also on insecure pages, which hide the API). */
  static readonly supported: boolean =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof window !== 'undefined' &&
    (typeof window.AudioContext === 'function' || typeof (window as any).webkitAudioContext === 'function');

  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private detector: NoteDetector | null = null;
  private buffer: Float32Array<ArrayBuffer> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private starting: Promise<void> | null = null;
  private armed: number[] | null = null;
  private lastUi = -Infinity;
  private lastHeard = '';
  private octaves = false;
  private sensitivity: MicSensitivity = 'normal';

  get active(): boolean {
    return this.timer !== null;
  }

  /** Asks for the microphone and starts listening. Rejects with an Error whose message can be shown to the user. */
  start(): Promise<void> {
    if (this.active) return Promise.resolve();
    this.starting ??= this.open().finally(() => (this.starting = null));
    return this.starting;
  }

  stop(): void {
    this.release();
    this.emit('status', { active: false, label: 'Microphone off' });
  }

  /** Count a note played an octave above or below the expected one (from the next arm() on). */
  setOctaves(on: boolean): void {
    this.octaves = on;
    this.detector?.setOctaves(on);
  }

  setSensitivity(level: MicSensitivity): void {
    this.sensitivity = level;
    this.detector?.setSensitivity(level);
  }

  arm(notes: number[] | null): void {
    this.armed = notes;
    this.detector?.arm(notes, getAudioContext().currentTime);
  }

  private async open(): Promise<void> {
    try {
      if (typeof window !== 'undefined' && window.isSecureContext === false) {
        throw new Error('The microphone only works on a secure page (https or localhost).');
      }
      if (!MicInput.supported) throw new Error('This browser does not support microphone input.');

      const ctx = getAudioContext();
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: RAW_AUDIO });
      } catch (err) {
        // Some browsers reject constraints they do not know instead of ignoring them.
        const name = err instanceof Error ? err.name : '';
        if (name !== 'OverconstrainedError' && name !== 'TypeError') throw new Error(describeError(err));
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (second) {
          throw new Error(describeError(second));
        }
      }
      this.stream = stream;
      await resumeAudio();

      // The context's rate is what the analyser delivers, whatever the device records at (16 kHz headsets, 48 kHz phones …).
      const detector = new NoteDetector(ctx.sampleRate, { octaves: this.octaves });
      detector.setSensitivity(this.sensitivity);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = detector.frameSize;
      analyser.smoothingTimeConstant = 0;
      const source = ctx.createMediaStreamSource(stream);
      source.connect(analyser); // deliberately not connected onwards: the microphone must never reach the speakers

      this.source = source;
      this.analyser = analyser;
      this.detector = detector;
      this.buffer = new Float32Array(analyser.fftSize);
      detector.arm(this.armed, ctx.currentTime);

      const track = stream.getAudioTracks()[0];
      track?.addEventListener('ended', () => {
        if (this.stream !== stream) return;
        this.release();
        this.emit('status', { active: false, label: 'Microphone disconnected', error: 'The microphone was disconnected.' });
      });
      this.timer = setInterval(() => this.poll(), POLL_MS);
      this.emit('status', { active: true, label: this.describe(track) });
    } catch (err) {
      this.release();
      const message = err instanceof Error ? err.message : describeError(err);
      this.emit('status', { active: false, label: 'Microphone unavailable', error: message });
      throw err instanceof Error ? err : new Error(message);
    }
  }

  private describe(track: MediaStreamTrack | undefined): string {
    const settings = track?.getSettings?.() ?? {};
    console.debug('[mic] track settings', settings);
    const processed = settings.echoCancellation === true || settings.noiseSuppression === true || settings.autoGainControl === true;
    const name = track?.label ? `Listening on ${track.label}` : 'Listening';
    return processed ? `${name} (browser voice processing is active — recognition may be less reliable)` : name;
  }

  private poll(): void {
    const { analyser, detector, buffer } = this;
    const ctx = getAudioContext();
    if (!analyser || !detector || !buffer || ctx.state !== 'running') return;
    analyser.getFloatTimeDomainData(buffer);
    const time = ctx.currentTime;
    const result = detector.process(buffer, time);
    for (const midi of result.hits) this.emit('hit', { midi });
    if (result.complete) this.emit('complete', {});

    if (time - this.lastUi >= 1 / UI_UPDATES_PER_SECOND) {
      this.lastUi = time;
      this.emit('level', { level: result.level });
      const heard = result.heard.join(',');
      if (heard !== this.lastHeard) {
        this.lastHeard = heard;
        this.emit('heard', { notes: result.heard });
      }
    }
  }

  private release(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.source = null;
    this.analyser = null;
    this.detector = null;
    this.buffer = null;
    this.lastUi = -Infinity;
    if (this.lastHeard) this.emit('heard', { notes: [] });
    this.lastHeard = '';
  }
}
