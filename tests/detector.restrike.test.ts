/** A key struck again more softly than the same pitch was struck a moment ago (synthetic piano). */
import { describe, expect, it } from 'vitest';
import { applyMic, renderStrikes, runWaitMode, type StepSpec, type Strike } from './helpers/harness';
import { synthRenderer } from './helpers/suite';

const FS = 48000;
const piano = synthRenderer(41);

function perform(strikes: Strike[], steps: StepSpec[], seconds: number) {
  const audio = applyMic(renderStrikes(strikes, FS, seconds, piano), FS, { noiseDb: -65, seed: 5 });
  return runWaitMode(audio, FS, steps).outcomes.map((o) => o.kind);
}

describe('NoteDetector · soft re-strike', () => {
  it('accepts a single note struck again more softly within the long memory', () => {
    for (const midi of [55, 60, 65]) {
      for (const gap of [0.5, 0.9, 1.5]) {
        const strikes: Strike[] = [
          { time: 0.4, midi, velocity: 0.9, hold: 0.25 },
          { time: 0.4 + gap, midi, velocity: 0.5, hold: 0.25 },
        ];
        const steps: StepSpec[] = [
          { notes: [midi], strikeTime: 0.4 },
          { notes: [midi], strikeTime: 0.4 + gap },
        ];
        expect(perform(strikes, steps, gap + 1.6), `midi ${midi}, gap ${gap}`).toEqual(['hit', 'hit']);
      }
    }
  });

  it('accepts a chord whose top note was struck louder on its own just before', () => {
    const strikes: Strike[] = [
      { time: 0.4, midi: 60, velocity: 0.9, hold: 0.35 },
      { time: 0.78, midi: 48, velocity: 0.5, hold: 0.8 },
      { time: 0.78, midi: 55, velocity: 0.5, hold: 0.8 },
      { time: 0.78, midi: 60, velocity: 0.4, hold: 0.8 },
    ];
    const steps: StepSpec[] = [
      { notes: [60], strikeTime: 0.4 },
      { notes: [48, 55, 60], strikeTime: 0.78 },
    ];
    expect(perform(strikes, steps, 2.4)).toEqual(['hit', 'hit']);
  });

  it('still refuses the ringing tail of the louder strike, alone or under wrong keys', () => {
    const loud: Strike = { time: 0.4, midi: 60, velocity: 0.9 };
    const steps: StepSpec[] = [{ notes: [60], strikeTime: 0.4 }, { notes: [48, 55, 60] }];
    expect(perform([loud], steps, 3)).toEqual(['hit', 'quiet']);
    const wrong: Strike[] = [loud, { time: 0.9, midi: 50, velocity: 0.5, hold: 0.8 }, { time: 0.9, midi: 57, velocity: 0.5, hold: 0.8 }];
    expect(perform(wrong, steps, 3)).toEqual(['hit', 'quiet']);
    const single: StepSpec[] = [{ notes: [60], strikeTime: 0.4 }, { notes: [60] }];
    expect(perform([loud, { time: 1.3, midi: 61, velocity: 0.5, hold: 0.5 }], single, 3)).toEqual(['hit', 'quiet']);
    expect(perform([loud, { time: 1.3, midi: 72, velocity: 0.5, hold: 0.5 }], single, 3)).toEqual(['hit', 'quiet']);
  });
});
