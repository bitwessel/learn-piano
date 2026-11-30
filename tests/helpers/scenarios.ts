/** Performance scripts (what is played) paired with wait-mode steps (what is expected). */
import type { Rng } from './dsp';
import type { StepSpec, Strike } from './harness';

export interface Scenario {
  label: string;
  strikes: Strike[];
  steps: StepSpec[];
  seconds: number;
}

/** Time of the first strike: leaves the detector a little history, as in real use. */
export const T0 = 0.4;

const vel = (rng: Rng, base = 0.7, spread = 0.15) => Math.min(1, Math.max(0.1, base + (rng() * 2 - 1) * spread));

export function single(midi: number, rng: Rng, velocity = 0.7, hold: number | undefined = 0.5): Scenario {
  return {
    label: `single ${midi}`,
    strikes: [{ time: T0, midi, velocity: vel(rng, velocity, 0.1), hold }],
    steps: [{ notes: [midi], strikeTime: T0 }],
    seconds: 1.3,
  };
}

/** The target is armed but `played` is struck instead: must never complete. */
export function wrongNotes(target: number[], played: number[], rng: Rng, hold: number | undefined = 0.6): Scenario {
  return {
    label: `expect [${target}] play [${played}]`,
    strikes: played.map((midi) => ({ time: T0 + rng() * 0.012, midi, velocity: vel(rng), hold })),
    steps: [{ notes: target }],
    seconds: 1.7,
  };
}

export function chord(notes: number[], rng: Rng, velocity = 0.7, hold: number | undefined = 0.6): Scenario {
  const strikes = notes.map((midi) => ({ time: T0 + rng() * 0.015, midi, velocity: vel(rng, velocity), hold }));
  return {
    label: `chord [${notes}]`,
    strikes,
    steps: [{ notes, strikeTime: Math.max(...strikes.map((s) => s.time)) }],
    seconds: 1.4,
  };
}

/** Same key struck `count` times `ioi` seconds apart, damped between strikes or ringing on (pedal). */
export function repeated(midi: number, ioi: number, count: number, pedal: boolean, rng: Rng): Scenario {
  const strikes: Strike[] = [];
  const steps: StepSpec[] = [];
  for (let i = 0; i < count; i++) {
    const time = T0 + i * ioi;
    strikes.push({ time, midi, velocity: vel(rng, 0.7, 0.08), hold: pedal ? undefined : ioi * 0.6 });
    steps.push({ notes: [midi], strikeTime: time });
  }
  return { label: `repeat ${midi} every ${ioi * 1000} ms${pedal ? ' pedal' : ''}`, strikes, steps, seconds: T0 + count * ioi + 0.6 };
}

/** One step per note; `overlap` > 1 = legato, undefined hold = pedal. */
export function run(notes: number[], ioi: number, mode: 'detached' | 'legato' | 'pedal', rng: Rng): Scenario {
  const hold = mode === 'pedal' ? undefined : mode === 'legato' ? ioi * 1.15 : ioi * 0.7;
  const strikes: Strike[] = [];
  const steps: StepSpec[] = [];
  notes.forEach((midi, i) => {
    const time = T0 + i * ioi + (rng() * 2 - 1) * 0.008;
    strikes.push({ time, midi, velocity: vel(rng, 0.65), hold });
    steps.push({ notes: [midi], strikeTime: time });
  });
  return { label: `run [${notes.slice(0, 4)}…] ${ioi * 1000} ms ${mode}`, strikes, steps, seconds: T0 + notes.length * ioi + 0.6 };
}

/** A sequence of steps (chords allowed), each held `hold` seconds or pedalled. */
export function sequence(stepsNotes: number[][], ioi: number, hold: number | undefined, rng: Rng): Scenario {
  const strikes: Strike[] = [];
  const steps: StepSpec[] = [];
  stepsNotes.forEach((notes, i) => {
    const times = notes.map(() => T0 + i * ioi + rng() * 0.012);
    notes.forEach((midi, j) => strikes.push({ time: times[j], midi, velocity: vel(rng), hold }));
    steps.push({ notes, strikeTime: Math.max(...times) });
  });
  return { label: `sequence ${stepsNotes.length} steps ${ioi * 1000} ms`, strikes, steps, seconds: T0 + stepsNotes.length * ioi + 0.7 };
}

/** The key is struck once and rings (pedal); the following identical step must wait for a second strike. */
export function ringingTail(notes: number[], rng: Rng): Scenario {
  return {
    label: `tail [${notes}]`,
    strikes: notes.map((midi) => ({ time: T0 + rng() * 0.01, midi, velocity: vel(rng, 0.8) })),
    steps: [{ notes, strikeTime: T0 + 0.01 }, { notes }],
    seconds: 3.2,
  };
}

/** `first` rings on; then `played` is struck although `expected` is armed. */
export function ringingThenWrong(first: number[], expected: number[], played: number[], gap: number, rng: Rng): Scenario {
  return {
    label: `[${first}] rings, expect [${expected}] play [${played}] +${gap * 1000} ms`,
    strikes: [
      ...first.map((midi) => ({ time: T0 + rng() * 0.01, midi, velocity: vel(rng, 0.8) })),
      ...played.map((midi) => ({ time: T0 + gap + rng() * 0.01, midi, velocity: vel(rng, 0.7), hold: 0.6 })),
    ],
    steps: [{ notes: first, strikeTime: T0 + 0.01 }, { notes: expected }],
    seconds: T0 + gap + 1.4,
  };
}

/** `first` rings on (pedal / held); `next` is then struck correctly. */
export function overRinging(first: number[], next: number[], gap: number, rng: Rng, nextVelocity = 0.65): Scenario {
  return {
    label: `[${first}] rings, then [${next}] +${gap * 1000} ms`,
    strikes: [
      ...first.map((midi) => ({ time: T0 + rng() * 0.01, midi, velocity: vel(rng, 0.8) })),
      ...next.map((midi) => ({ time: T0 + gap + rng() * 0.01, midi, velocity: vel(rng, nextVelocity), hold: 0.6 })),
    ],
    steps: [
      { notes: first, strikeTime: T0 + 0.01 },
      { notes: next, strikeTime: T0 + gap + 0.01 },
    ],
    seconds: T0 + gap + 1.2,
  };
}

/**
 * One two-hand step. `balanceDb` > 0 makes the right hand louder than the left by that much
 * (< 0: softer); `spread` is the time over which the notes are rolled.
 */
export function twoHands(left: number[], right: number[], rng: Rng, balanceDb = 0, spread = 0.015): Scenario {
  const base = vel(rng, 0.7, 0.08);
  const quieter = 10 ** (-Math.abs(balanceDb) / 30); // gain goes with velocity^1.5
  const strikes: Strike[] = [
    ...left.map((midi) => ({ time: T0 + rng() * spread, midi, velocity: base * (balanceDb > 0 ? quieter : 1), hold: 0.6 })),
    ...right.map((midi) => ({ time: T0 + rng() * spread, midi, velocity: base * (balanceDb < 0 ? quieter : 1), hold: 0.6 })),
  ];
  const notes = [...left, ...right];
  return {
    label: `LH [${left}] + RH [${right}] balance ${balanceDb} dB spread ${Math.round(spread * 1000)} ms`,
    strikes,
    steps: [{ notes, strikeTime: Math.max(...strikes.map((x) => x.time)) }],
    seconds: 1.5,
  };
}

/**
 * The player repeats the last thing they did `times` times, `gap` seconds apart, with the usual
 * variation in force and timing: for a step that should complete these are retries; for wrong
 * input (a final step without strike time) it is the same mistake made again and again.
 */
export function repeated4(sc: Scenario, rng: Rng, times = 4, gap = 0.7, pedal = false): Scenario {
  const last = sc.steps[sc.steps.length - 1];
  const setup = sc.steps.length > 1 ? Math.max(...sc.steps.slice(0, -1).map((x) => x.strikeTime ?? 0)) + 0.1 : -Infinity;
  const attempt = sc.strikes.filter((x) => x.time > setup);
  const strikes = [...sc.strikes];
  const retryTimes: number[] = [];
  for (let i = 1; i < times; i++) {
    const shifted = attempt.map((x) => ({
      ...x,
      time: x.time + i * gap + (rng() * 2 - 1) * 0.012,
      velocity: Math.min(1, Math.max(0.15, (x.velocity ?? 0.7) * (0.85 + 0.3 * rng()))),
      hold: pedal ? x.hold : Math.min(x.hold ?? 0.6, 0.6),
    }));
    strikes.push(...shifted);
    if (shifted.length) retryTimes.push(Math.max(...shifted.map((x) => x.time)));
  }
  // Without pedal the first attempt is released as well, so that every retry strikes damped strings.
  const first = new Set(attempt);
  const all = strikes.map((x) => (first.has(x) && !pedal ? { ...x, hold: Math.min(x.hold ?? 0.6, 0.6) } : x));
  const steps = sc.steps.map((x) => (x === last && x.strikeTime !== undefined ? { ...x, retryTimes } : x));
  return { label: `${times}× ${sc.label}`, strikes: all, steps, seconds: sc.seconds + (times - 1) * gap };
}

/** A chord rolled from the bottom up over `spread` seconds, the pedal holding every note. */
export function rolled(notes: number[], spread: number, rng: Rng): Scenario {
  const sorted = [...notes].sort((a, b) => a - b);
  const strikes = sorted.map((midi, i) => ({
    time: T0 + (i * spread) / (sorted.length - 1) + (rng() * 2 - 1) * 0.008,
    midi,
    velocity: vel(rng, 0.68, 0.1),
  }));
  return {
    label: `rolled [${sorted}] over ${Math.round(spread * 1000)} ms`,
    strikes,
    steps: [{ notes: sorted, strikeTime: Math.max(...strikes.map((x) => x.time)) }],
    seconds: T0 + spread + 1.1,
  };
}
