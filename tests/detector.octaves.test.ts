/** Octave tolerance (`octaves`): an expected note may be played an octave higher or lower (synthetic piano). */
import { describe, expect, it } from 'vitest';
import { NoteDetector } from '../src/audio/detector';
import { applyMic, renderStrikes, runWaitMode, type StepSpec, type Strike } from './helpers/harness';
import { synthRenderer } from './helpers/suite';

const FS = 48000;
const piano = synthRenderer(41);
const T = 0.4;

/** `wrong`: the step is not played as expected, so it must not complete. */
function perform(played: number[], expected: number[], octaves: boolean, wrong = false) {
  const strikes: Strike[] = played.map((midi) => ({ time: T, midi, velocity: 0.7, hold: 0.6 }));
  const steps: StepSpec[] = [{ notes: expected, strikeTime: wrong ? undefined : T }];
  const audio = applyMic(renderStrikes(strikes, FS, 1.6, piano), FS, { noiseDb: -65, seed: 5 });
  return runWaitMode(audio, FS, steps, { detector: { octaves } }).outcomes[0].kind;
}

describe('NoteDetector · octave tolerance', () => {
  it('accepts a single note an octave lower or higher only when enabled', () => {
    for (const midi of [40, 55, 60, 67, 76]) {
      for (const shift of [-12, 12]) {
        expect(perform([midi + shift], [midi], true), `${midi}${shift > 0 ? '+' : ''}${shift}`).toBe('hit');
        expect(perform([midi + shift], [midi], false, true), `${midi}${shift > 0 ? '+' : ''}${shift} strict`).toBe('quiet');
      }
    }
  });

  it('still requires the step as written to be played exactly when that is what happens', () => {
    for (const notes of [[60], [48, 55, 64], [43, 59, 62, 67]]) expect(perform(notes, notes, true), `${notes}`).toBe('hit');
  });

  it('accepts a chord with the whole chord or one note moved by an octave', () => {
    expect(perform([60, 64, 67], [48, 52, 55], true)).toBe('hit');
    expect(perform([48, 64, 67], [60, 64, 67], true)).toBe('hit');
    expect(perform([45, 69, 72], [33, 69, 72], true)).toBe('hit');
  });

  it('rejects other wrong keys', () => {
    for (const midi of [48, 60, 64, 71]) {
      for (const off of [-2, -1, 1, 2, 7]) expect(perform([midi + off], [midi], true, true), `${midi} played ${midi + off}`).toBe('quiet');
    }
  });

  it('does not let a chord pass with a note missing because another note is its octave', () => {
    // Moving the missing bass up onto the note an octave above it would let fewer keys pass for the step.
    for (const [played, expected] of [
      [[60], [48, 60]],
      [[55, 64], [43, 55, 64]],
      [[57, 64, 69], [45, 57, 64, 69]],
    ]) {
      expect(perform(played, expected, false, true), `${expected} strict`).toBe('quiet');
      expect(perform(played, expected, true, true), `${expected}`).toBe('quiet');
    }
  });

  it('reports the expected note as hit, not the key that was played', () => {
    const det = new NoteDetector(FS, { octaves: true });
    const audio = applyMic(renderStrikes([{ time: T, midi: 72, velocity: 0.7, hold: 0.6 }], FS, 1.2, piano), FS, { noiseDb: -65, seed: 5 });
    const frame = det.frameSize;
    const padded = new Float32Array(frame + audio.length);
    padded.set(audio, frame);
    det.arm([60], 0);
    const hits: number[] = [];
    let complete = false;
    for (let end = frame + 960; end <= padded.length; end += 960) {
      const r = det.process(padded.subarray(end - frame, end), (end - frame) / FS);
      hits.push(...r.hits);
      complete ||= r.complete;
    }
    expect(complete).toBe(true);
    expect(hits).toEqual([60]);
  });
});
