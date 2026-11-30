/** Behaviour of the note detector on a synthetic piano (fast, no external files). */
import { describe, expect, it } from 'vitest';
import { NoteDetector } from '../src/audio/detector';
import { addRoomNoise, dbToGain, makeRng } from './helpers/dsp';
import { applyMic, renderStrikes, runWaitMode, type RunOptions, type StepSpec, type Strike } from './helpers/harness';
import { synthRenderer } from './helpers/suite';

const FS = 48000;
const piano = synthRenderer(41);

function perform(strikes: Strike[], steps: StepSpec[], seconds: number, opts: RunOptions = {}, sampleRate = FS, detune = 0) {
  const renderer = detune ? synthRenderer(41, detune) : piano;
  const audio = applyMic(renderStrikes(strikes, sampleRate, seconds, renderer), sampleRate, { noiseDb: -65, seed: 5 });
  return runWaitMode(audio, sampleRate, steps, opts);
}

const strike = (midi: number, time = 0.4, hold: number | undefined = 0.5): Strike => ({ time, midi, hold });

describe('NoteDetector', () => {
  it('asks for a power-of-two frame that an AnalyserNode can deliver, at any sample rate', () => {
    for (const rate of [16000, 22050, 32000, 44100, 48000, 88200, 96000]) {
      const size = new NoteDetector(rate).frameSize;
      expect(Math.log2(size) % 1).toBe(0);
      expect(size).toBeLessThanOrEqual(32768);
    }
    const det = new NoteDetector(FS);
    expect(() => det.process(new Float32Array(det.frameSize / 2), 1)).toThrow(/samples/);
  });

  it('stays quiet in silence and in room noise', () => {
    const noise = addRoomNoise(new Float32Array(FS * 3), dbToGain(-35), makeRng(2));
    for (const audio of [new Float32Array(FS * 2), noise]) {
      const res = runWaitMode(audio, FS, [{ notes: [60] }, { notes: [45, 64] }]);
      expect(res.outcomes[0].kind).toBe('quiet');
      expect(res.outcomes[0].hits).toEqual([]);
      expect(res.heard).toEqual([]);
    }
  });

  it('recognises single notes from C2 to C7 within a quarter of a second', () => {
    for (let midi = 36; midi <= 96; midi += 5) {
      const { outcomes } = perform([strike(midi)], [{ notes: [midi], strikeTime: 0.4 }], 1.2);
      expect(outcomes[0].kind, `note ${midi}`).toBe('hit');
      expect(outcomes[0].latency!, `note ${midi}`).toBeLessThan(0.25);
    }
  });

  it('does not accept a neighbouring key, the octave below or the octave above', () => {
    for (const target of [43, 55, 60, 67, 76, 88]) {
      for (const offset of [-12, -2, -1, 1, 2, 12]) {
        const { outcomes } = perform([strike(target + offset)], [{ notes: [target] }], 1.4);
        expect(outcomes[0].kind, `expect ${target}, play ${target + offset}`).toBe('quiet');
      }
    }
  });

  it('completes a chord only when every note was struck', () => {
    const chord = [60, 64, 67];
    const full = perform(chord.map((m) => strike(m)), [{ notes: chord, strikeTime: 0.4 }], 1.2);
    expect(full.outcomes[0].kind).toBe('hit');
    expect(full.outcomes[0].hits.map((h) => h.midi).sort()).toEqual(chord);

    const partial = perform([strike(60), strike(67)], [{ notes: chord }], 1.4);
    expect(partial.outcomes[0].kind).toBe('quiet');
    expect(partial.outcomes[0].hits.map((h) => h.midi).sort()).toEqual([60, 67]);
  });

  it('needs a new strike for the same note in the next step', () => {
    const ringing = perform([strike(62, 0.4, undefined)], [{ notes: [62], strikeTime: 0.4 }, { notes: [62] }], 3);
    expect(ringing.outcomes.map((o) => o.kind)).toEqual(['hit', 'quiet']);

    const again = perform(
      [strike(62, 0.4, 0.25), strike(62, 0.9, 0.25)],
      [
        { notes: [62], strikeTime: 0.4 },
        { notes: [62], strikeTime: 0.9 },
      ],
      1.8,
    );
    expect(again.outcomes.map((o) => o.kind)).toEqual(['hit', 'hit']);
  });

  it('counts a strike shortly before arm(), but not an old one', () => {
    const early = perform([strike(64, 0.4)], [{ notes: [64], strikeTime: 0.4 }], 1.4, { armAt: 0.55 });
    expect(early.outcomes[0].kind).toBe('hit');
    const stale = perform([strike(64, 0.4, undefined)], [{ notes: [64] }], 2.5, { armAt: 1.1 });
    expect(stale.outcomes[0].kind).toBe('quiet');
  });

  it('copes with an irregular timer and recovers from long stalls', () => {
    const jittery = perform([strike(57), strike(69, 0.9)], [{ notes: [57], strikeTime: 0.4 }, { notes: [69], strikeTime: 0.9 }], 1.8, {
      tick: 0.045,
      jitter: 0.04,
    });
    expect(jittery.outcomes.map((o) => o.kind)).toEqual(['hit', 'hit']);

    // 1.2 s without a call (tab in the background): history is dropped, the next note is still found.
    const det = new NoteDetector(FS);
    const audio = renderStrikes([strike(60, 2.0)], FS, 3, piano);
    const padded = new Float32Array(det.frameSize + audio.length);
    padded.set(audio, det.frameSize);
    det.arm([60], 0);
    let complete = false;
    for (let t = 0.02; t < 3; t += t > 0.5 && t < 0.52 ? 1.2 : 0.02) {
      const end = Math.round(t * FS);
      complete ||= det.process(padded.subarray(end, end + det.frameSize), end / FS).complete;
    }
    expect(complete).toBe(true);
  });

  it('works at the sample rates browsers hand out', () => {
    for (const rate of [16000, 22050, 32000, 44100, 96000]) {
      for (const midi of [48, 64, 81]) {
        const ok = perform([strike(midi)], [{ notes: [midi], strikeTime: 0.4 }], 1.3, {}, rate);
        expect(ok.outcomes[0].kind, `${midi} at ${rate} Hz`).toBe('hit');
        const wrong = perform([strike(midi + 1)], [{ notes: [midi] }], 1.3, {}, rate);
        expect(wrong.outcomes[0].kind, `${midi}+1 at ${rate} Hz`).toBe('quiet');
      }
    }
  });

  it('follows an instrument that is tuned flat', () => {
    const notes = [60, 64, 67, 72, 55, 62];
    const strikes = notes.map((m, i) => strike(m, 0.4 + i * 0.5, 0.35));
    const steps = notes.map((m, i) => ({ notes: [m], strikeTime: 0.4 + i * 0.5 }));
    const res = perform(strikes, steps, 3.6, {}, FS, -28);
    expect(res.outcomes.map((o) => o.kind)).toEqual(notes.map(() => 'hit'));
    expect(res.detector.tuningCents).toBeGreaterThan(-38);
    expect(res.detector.tuningCents).toBeLessThan(-18);
  });

  it('reports what is sounding and how loud', () => {
    const chord = [48, 64, 67];
    const res = perform(chord.map((m) => strike(m, 0.4, 1.0)), [{ notes: chord, strikeTime: 0.4 }], 1.6);
    const during = res.heard.filter((h) => h.time > 0.7 && h.time < 1.3);
    expect(during.length).toBeGreaterThan(5);
    for (const h of during) expect(h.notes).toEqual(chord);

    const det = new NoteDetector(FS);
    const loud = Float32Array.from({ length: det.frameSize }, (_, i) => 0.3 * Math.sin(i * 0.05));
    expect(det.process(new Float32Array(det.frameSize), 0.1).level).toBe(0);
    expect(det.process(loud, 0.2).level).toBeGreaterThan(0.8);
  });

  it('is cheap enough to run every ~20 ms on the main thread', () => {
    const strikes = Array.from({ length: 30 }, (_, i) => strike(40 + ((i * 7) % 45), 0.2 + i * 0.25));
    const audio = renderStrikes(strikes, FS, 8, piano);
    const res = runWaitMode(audio, FS, [{ notes: [48, 52, 55, 60, 64, 67, 72, 76] }]);
    // ≈ 35 ms per second of audio on a 2020s laptop core; phones are several times slower.
    console.log(`detector cost: ${res.cpuMsPerSecond.toFixed(1)} ms of CPU per second of audio (8 armed notes, 48 kHz)`);
    expect(res.cpuMsPerSecond).toBeLessThan(250);
  });
});
