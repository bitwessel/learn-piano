/**
 * The evaluation suite: families of scenarios × recording conditions, tallied
 * into recall / false-accept tables. `density` scales how many variations each
 * family generates (1 = quick CI subset, larger = sweep).
 */
import { makeRng, type Rng } from './dsp';
import { applyMic, renderStrikes, runWaitMode, Tally, type MicModel, type NoteRenderer, type RunOptions } from './harness';
import type { SampleBank } from './samples';
import {
  chord,
  overRinging,
  repeated,
  repeated4,
  ringingTail,
  ringingThenWrong,
  rolled,
  run,
  sequence,
  single,
  twoHands,
  wrongNotes,
  type Scenario,
} from './scenarios';
import { synthNote, type SynthNoteOptions } from './synthPiano';

export interface Condition {
  name: string;
  sampleRate: number;
  mic: MicModel;
  renderer: NoteRenderer;
  /** Whole-instrument detuning in cents. */
  detune?: number;
}

export interface Family {
  name: string;
  scenarios: Scenario[];
}

export function sampleRenderer(bank: SampleBank, detune = 0): NoteRenderer {
  return (midi, sampleRate, o) =>
    bank.render(midi, sampleRate, { hold: o.hold, cents: (o.cents ?? 0) + detune, seconds: Math.min(o.seconds, 4) });
}

export function synthRenderer(seed: number, detune = 0, extra: SynthNoteOptions = {}): NoteRenderer {
  return (midi, sampleRate, o) => {
    // Seeded per note so that a scenario renders identically no matter what was rendered before it.
    const rng = makeRng(seed * 7919 + midi * 104729 + Math.round(o.velocity * 1e6) + Math.round((o.hold ?? 9) * 1e4));
    return synthNote(midi, sampleRate, rng, {
      velocity: o.velocity,
      hold: o.hold,
      // Individual strings are never perfectly in tune with each other.
      cents: (o.cents ?? 0) + detune + (rng() * 2 - 1) * 6,
      seconds: Math.min(o.seconds, 3.5),
      ...extra,
    });
  };
}

export function conditions(bank: SampleBank | null): Condition[] {
  const list: Condition[] = [];
  if (bank) {
    list.push(
      { name: 'samples · clean 44.1k', sampleRate: 44100, mic: { noiseDb: -75, seed: 11 }, renderer: sampleRenderer(bank) },
      {
        name: 'samples · phone 48k',
        sampleRate: 48000,
        mic: { highPassHz: 180, gainDb: -10, noiseDb: -58, room: { rt60: 0.35, wet: 0.3 }, seed: 12 },
        renderer: sampleRenderer(bank),
      },
      {
        // A digital keyboard's own small speakers into an iPhone that levels its input.
        name: 'samples · keyboard→iPhone 48k',
        sampleRate: 48000,
        mic: {
          speaker: [
            { hz: 320, q: 1.2, gainDb: 6 },
            { hz: 2400, q: 2, gainDb: 5 },
          ],
          highPassHz: 260,
          gainDb: -6,
          noiseDb: -56,
          room: { rt60: 0.4, wet: 0.35 },
          agc: { thresholdDb: -38, ratio: 6, attack: 0.003, release: 0.3 },
          seed: 14,
        },
        renderer: sampleRenderer(bank),
      },
      {
        name: 'samples · far/quiet 44.1k',
        sampleRate: 44100,
        mic: { highPassHz: 120, gainDb: -26, noiseDb: -62, room: { rt60: 0.5, wet: 0.4 }, seed: 13 },
        renderer: sampleRenderer(bank, 12),
      },
    );
  }
  list.push(
    { name: 'synth · clean 48k', sampleRate: 48000, mic: { noiseDb: -75, seed: 21 }, renderer: synthRenderer(31) },
    {
      name: 'synth · phone 44.1k −18c',
      sampleRate: 44100,
      mic: { highPassHz: 200, gainDb: -8, noiseDb: -55, room: { rt60: 0.3, wet: 0.3 }, seed: 22 },
      renderer: synthRenderer(32, -18, { inharmonicityScale: 1.8 }),
    },
    {
      name: 'synth · noisy 48k +15c',
      sampleRate: 48000,
      mic: { gainDb: 4, noiseDb: -44, seed: 23 },
      renderer: synthRenderer(33, 15, { beating: 2 }),
    },
  );
  return list;
}

const range = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let m = from; m <= to; m += step) out.push(m);
  return out;
};

const pick = <T>(rng: Rng, items: T[]): T => items[Math.floor(rng() * items.length)];

const REGISTERS: [string, number, number][] = [
  ['A0–B1', 21, 35],
  ['C2–B2', 36, 47],
  ['C3–B3', 48, 59],
  ['C4–B5', 60, 83],
  ['C6–C7', 84, 96],
  ['C#7–C8', 97, 108],
];

const TRIADS = [
  [0, 4, 7],
  [0, 3, 7],
  [0, 3, 8],
  [0, 5, 9],
  [0, 4, 7, 10],
  [0, 4, 7, 12],
];

export function positiveFamilies(density: number, seed = 1): Family[] {
  const rng = makeRng(seed);
  const fams: Family[] = [];
  const every = (n: number) => Math.max(1, Math.round(n / density));

  for (const [name, lo, hi] of REGISTERS) {
    const scenarios: Scenario[] = [];
    for (const midi of range(lo, hi, every(3))) {
      scenarios.push(single(midi, rng, 0.7));
      if (density >= 2) scenarios.push(single(midi, rng, 1.0, undefined));
    }
    fams.push({ name: `single ${name}`, scenarios });
    fams.push({ name: `soft single ${name}`, scenarios: range(lo + 1, hi, every(4)).map((m) => single(m, rng, 0.25)) });
  }

  const rh: Scenario[] = [];
  for (const root of range(57, 79, every(4))) for (const t of TRIADS.slice(0, density >= 2 ? 6 : 3)) rh.push(chord(t.map((i) => root + i), rng));
  fams.push({ name: 'chord RH (A3–C7)', scenarios: rh });

  const lh: Scenario[] = [];
  for (const root of range(36, 55, every(4))) {
    for (const t of [[0, 7], [0, 4, 7], [0, 3, 7], [0, 7, 12], [0, 12]].slice(0, density >= 2 ? 5 : 3)) lh.push(chord(t.map((i) => root + i), rng));
  }
  fams.push({ name: 'chord LH (C2–G4)', scenarios: lh });

  const both: Scenario[] = [];
  for (const root of range(36, 47, every(3))) {
    both.push(chord([root, root + 24, root + 28, root + 31], rng));
    both.push(chord([root, root + 7, root + 28, root + 31, root + 36], rng));
    both.push(chord([root, root + 12, root + 19, root + 24, root + 28, root + 31], rng));
    both.push(chord([root + 12, root + 16 + 12], rng));
  }
  fams.push({ name: 'chord both hands (4–6 notes)', scenarios: both });

  fams.push({ name: 'octaves', scenarios: range(36, 84, every(4)).map((m) => chord([m, m + 12], rng)) });
  fams.push({ name: 'tenths / wide intervals', scenarios: range(36, 76, every(4)).map((m) => chord([m, m + pick(rng, [15, 16, 19, 24])], rng)) });

  for (const ioi of [0.2, 0.3, 0.5]) {
    for (const pedal of [false, true]) {
      const scenarios = range(40, 88, every(6)).map((m) => repeated(m + Math.floor(rng() * 3), ioi, 5, pedal, rng));
      fams.push({ name: `repeat ${ioi * 1000} ms ${pedal ? 'pedal' : 'detached'}`, scenarios });
    }
  }

  const major = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24];
  for (const mode of ['detached', 'legato', 'pedal'] as const) {
    const scenarios: Scenario[] = [];
    for (const start of range(43, 72, every(6))) {
      scenarios.push(run(major.map((i) => start + i), 0.125, mode, rng));
      scenarios.push(run([...major].reverse().map((i) => start + i), 0.125, mode, rng));
      if (density >= 2) scenarios.push(run(range(start, start + 12), 0.125, mode, rng));
    }
    fams.push({ name: `run 16ths@120 ${mode}`, scenarios });
  }

  const held: Scenario[] = [];
  for (const bass of [[36, 43], [41, 48], [48, 52, 55], [43, 55], [33, 45]]) {
    for (let i = 0; i < Math.max(2, density * 2); i++) {
      const top = 60 + Math.floor(rng() * 24);
      held.push(overRinging(bass, [top], pick(rng, [0.3, 0.5, 0.9]), rng));
      if (i % 2 === 0) held.push(overRinging(bass, [top, top + pick(rng, [3, 4, 7])], 0.5, rng));
    }
  }
  fams.push({ name: 'melody over ringing bass', scenarios: held });

  const after: Scenario[] = [];
  for (const base of range(40, 90, every(3))) {
    const offset = pick(rng, [-12, -7, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 7, 12]);
    after.push(overRinging([base], [base + offset], pick(rng, [0.15, 0.25, 0.4, 0.7]), rng));
  }
  fams.push({ name: 'note while another rings', scenarios: after });

  const softAfter: Scenario[] = [];
  for (const base of range(43, 88, every(4))) {
    softAfter.push(overRinging([base], [base + pick(rng, [-2, -1, 1, 2, 5, 7])], pick(rng, [0.3, 0.5]), rng, 0.35));
  }
  fams.push({ name: 'soft note while loud one rings', scenarios: softAfter });

  const seq: Scenario[] = [];
  for (let i = 0; i < 3 * density; i++) {
    const root = 48 + Math.floor(rng() * 12);
    const prog = [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7], [-3, 0, 4], [5, 9, 12]].map((c) => c.map((x) => root + x));
    seq.push(sequence(prog, pick(rng, [0.4, 0.6]), pick(rng, [0.35, undefined]), rng));
    const mixed = [[root - 12, root + 12], [root + 14], [root + 16], [root - 5, root + 12], [root + 12], [root + 11]];
    seq.push(sequence(mixed, 0.35, pick(rng, [0.4, undefined]), rng));
  }
  fams.push({ name: 'chord progressions / two hands', scenarios: seq });
  return [...fams, ...twoHandFamilies(density, seed + 100), ...balladFamilies(density, seed + 200)];
}

/** Close-position right-hand chords of a pop ballad in B-flat major, some with seconds in them. */
const BALLAD_CHORDS = [
  [65, 69, 72, 77],
  [62, 65, 70, 74],
  [60, 62, 65, 69],
  [58, 62, 65, 70],
  [63, 67, 70, 75],
  [65, 67, 70, 74],
  [67, 70, 74, 79],
  [72, 77, 84],
  [58, 62, 65, 69, 72],
  [62, 63, 67, 70],
  [60, 65, 67, 72],
  [63, 65, 70, 72, 77],
];
const BALLAD_BASS = [39, 41, 43, 46, 34, 36];

/**
 * The texture of a pedalled pop-ballad arrangement: full right-hand chords (also rolled, also
 * repeated while they still ring), a low left-hand note under them, broken left-hand figures.
 */
export function balladFamilies(density: number, seed: number): Family[] {
  const rng = makeRng(seed);
  const rounds = Math.max(1, Math.round(density));
  const alone: Scenario[] = [];
  const withBass: Scenario[] = [];
  const rolls: Scenario[] = [];
  const again: Scenario[] = [];
  const thin = density < 1 ? Math.round(1 / density) : 1;
  for (let r = 0; r < rounds; r++) {
    for (const notes of BALLAD_CHORDS.filter((_, i) => i % thin === 0)) {
      const shift = r === 0 ? 0 : pick(rng, [-2, -1, 1, 2, 3]);
      const chordNotes = notes.map((m) => m + shift);
      alone.push(chord(chordNotes, rng, 0.7, undefined));
      const bass = pick(rng, BALLAD_BASS.filter((b) => chordNotes[0] - b >= 24)) + shift;
      withBass.push(twoHands([bass], chordNotes, rng, pick(rng, [-6, 0, 0, 6]), pick(rng, [0.01, 0.03])));
      rolls.push(rolled(chordNotes, pick(rng, [0.15, 0.25, 0.4]), rng));
      rolls.push(rolled([bass, ...chordNotes], pick(rng, [0.2, 0.3, 0.4]), rng));
      again.push(sequence([chordNotes, chordNotes, chordNotes], pick(rng, [0.6, 0.9, 1.2]), undefined, rng));
    }
  }
  const figures: Scenario[] = [];
  for (const root of [39, 41, 34, 43, 36, 38].slice(0, density < 1 ? 2 : density < 2 ? 4 : 6)) {
    figures.push(run([root, root + 7, root + 12, root + 7, root + 12, root + 16], 0.3, 'pedal', rng));
    figures.push(run([root, root + 7, root + 12], 0.3, 'pedal', rng));
  }
  return [
    { name: 'ballad RH chord 4–5 notes (clusters)', scenarios: alone },
    { name: 'ballad RH chord + LH bass 2+ octaves below', scenarios: withBass },
    { name: 'ballad chord rolled over 150–400 ms', scenarios: rolls },
    { name: 'ballad chord re-struck under pedal (0.6–1.2 s)', scenarios: again },
    { name: 'ballad LH broken figure under pedal (300 ms)', scenarios: figures },
  ];
}

const BALANCES = [-12, -6, 0, 0, 6, 12];
const SPREADS = [0.005, 0.015, 0.03, 0.06];

/** "Both hands" practice: nearly every step is a left-hand note or shape plus a right-hand one. */
export function twoHandFamilies(density: number, seed: number): Family[] {
  const rng = makeRng(seed);
  const step = Math.max(1, Math.round(2 / density));
  const pairs = (intervals: number[]): Scenario[] => {
    const out: Scenario[] = [];
    for (const interval of intervals) {
      for (let left = Math.max(36, 60 - interval); left <= Math.min(60, 84 - interval); left += step + 1) {
        out.push(twoHands([left], [left + interval], rng, pick(rng, BALANCES), pick(rng, SPREADS)));
      }
    }
    return out;
  };
  const fams: Family[] = [
    { name: '2H note+note: octave / 12th / 15th / 3 octaves', scenarios: pairs([12, 19, 24, 36]) },
    { name: '2H note+note: tenth / seventeenth', scenarios: pairs([15, 16, 27, 28]) },
    { name: '2H note+note: other intervals', scenarios: pairs([4, 7, 9, 10, 14, 17, 21, 22, 26, 31, 33]) },
  ];

  const shapes: Scenario[] = [];
  for (let root = 36; root <= 55; root += step) {
    const left = pick(rng, [[root], [root, root + 7], [root, root + 12], [root + pick(rng, [4, 7])]]);
    const top = root + (root < 46 ? 24 : 12);
    const right = pick(rng, [
      [top, top + 4, top + 7],
      [top + 4, top + 7, top + 12],
      [top - 5, top, top + 4],
      [top, top + 3, top + 7],
      [top + 4, top + 12],
      [top, top + 4],
      [top + 7, top + 16],
    ]);
    shapes.push(twoHands(left, right, rng, pick(rng, BALANCES), pick(rng, SPREADS)));
    shapes.push(twoHands(left, right.map((m) => m + 12).filter((m) => m <= 96), rng, pick(rng, BALANCES), pick(rng, SPREADS)));
  }
  fams.push({ name: '2H LH note/5th/8ve + RH triad/dyad', scenarios: shapes });

  const big: Scenario[] = [];
  for (let root = 36; root <= 47; root += step) {
    const voicings = [
      [[root, root + 12], [root + 24, root + 28, root + 31]],
      [[root, root + 7], [root + 16, root + 19, root + 24]],
      [[root, root + 7, root + 12], [root + 19, root + 24, root + 28]],
      [[root + 12, root + 19], [root + 28, root + 31, root + 36, root + 40]],
    ];
    for (const [left, right] of voicings) big.push(twoHands(left, right, rng, pick(rng, BALANCES), pick(rng, SPREADS)));
  }
  fams.push({ name: '2H chords 4–6 notes, balance ±12 dB, rolled', scenarios: big });

  const tenths: Scenario[] = [];
  for (let left = 36; left <= 60; left += step) {
    tenths.push(twoHands([left], [left + pick(rng, [15, 16])], rng, pick(rng, BALANCES), pick(rng, SPREADS)));
  }
  fams.push({ name: '2H tenths C2–C4, balance ±12 dB, rolled', scenarios: tenths });
  return fams;
}

/** Every positive class whose last step can simply be struck again (does a step ever stay stuck?). */
export function retryFamilies(density: number, seed = 5): Family[] {
  const rng = makeRng(seed);
  const out: Family[] = [];
  for (const f of positiveFamilies(density)) {
    const single = f.scenarios.every((sc) => sc.steps.length === 1);
    // Pedalled ballad sequences: the last step is struck again while everything keeps ringing.
    const pedalled = f.name.startsWith('ballad') && !single;
    if (single || pedalled) out.push({ name: f.name, scenarios: f.scenarios.map((sc) => repeated4(sc, rng, 4, 0.7, pedalled)) });
  }
  return out;
}

/** Every wrong-input class with the wrong input made four times in a row. */
export function repeatedWrongFamilies(density: number, seed = 6): Family[] {
  const rng = makeRng(seed);
  return negativeFamilies(density).map((f) => ({
    name: `4× ${f.name}`,
    scenarios: f.scenarios.map((sc) => repeated4(sc, rng)),
  }));
}

/** Two-hand steps played wrongly (the wrong note is never a harmonic of the other hand's note). */
export function wrongTwoHandFamilies(density: number, seed: number): Family[] {
  const rng = makeRng(seed);
  const step = Math.max(1, Math.round(3 / density));
  const missing: Scenario[] = [];
  const wrong: Scenario[] = [];
  for (const interval of [4, 7, 9, 10, 14, 15, 16, 17, 21, 22, 26, 27, 33]) {
    for (let left = Math.max(36, 60 - interval); left <= Math.min(60, 84 - interval); left += step + 2) {
      const right = left + interval;
      missing.push(wrongNotes([left, right], [pick(rng, [left, right])], rng));
      const off = pick(rng, [-2, -1, 1, 2]);
      if (rng() < 0.5) wrong.push(wrongNotes([left, right], [left, right + off], rng));
      else wrong.push(wrongNotes([left, right], [left + off, right], rng));
    }
  }
  return [
    { name: '2H note+note: one hand missing', scenarios: missing },
    { name: '2H note+note: one note a (half) step off', scenarios: wrong },
  ];
}

export function negativeFamilies(density: number, seed = 2): Family[] {
  const rng = makeRng(seed);
  const fams: Family[] = [];
  const every = (n: number) => Math.max(1, Math.round(n / density));
  const inRange = (m: number) => m >= 21 && m <= 108;

  fams.push({ name: 'silence / noise only', scenarios: range(24, 104, every(5)).map((m) => wrongNotes([m], [], rng)) });

  const intervals: [string, number[]][] = [
    ['wrong −1', [-1]],
    ['wrong +1', [1]],
    ['wrong −2', [-2]],
    ['wrong +2', [2]],
    ['wrong +12', [12]],
    ['wrong −12', [-12]],
    ['wrong +19', [19]],
    ['wrong −19', [-19]],
    ['wrong −24', [-24]],
    ['wrong other interval', [-28, -17, -9, -7, -5, -4, -3, 3, 4, 5, 7, 9, 16, 24]],
  ];
  for (const [name, offsets] of intervals) {
    const scenarios: Scenario[] = [];
    for (const target of range(24, 106, every(4))) {
      const played = target + pick(rng, offsets);
      if (inRange(played)) scenarios.push(wrongNotes([target], [played], rng, pick(rng, [0.6, undefined])));
    }
    fams.push({ name, scenarios });
  }

  const missing: Scenario[] = [];
  const oneWrong: Scenario[] = [];
  for (const root of range(40, 76, every(4))) {
    for (const t of TRIADS.slice(0, density >= 2 ? 5 : 2)) {
      const notes = t.map((i) => root + i);
      const drop = Math.floor(rng() * notes.length);
      // A dropped octave doubling cannot be told apart by design; that case is reported separately.
      const rest = notes.filter((_, i) => i !== drop);
      if (!rest.some((m) => [12, 19, 24, 28].includes(notes[drop] - m))) missing.push(wrongNotes(notes, rest, rng));
      const swap = Math.floor(rng() * notes.length);
      const off = pick(rng, [-2, -1, 1, 2]);
      const played = notes.map((m, i) => (i === swap ? m + off : m));
      if (new Set(played).size === played.length) oneWrong.push(wrongNotes(notes, played, rng));
    }
  }
  fams.push({ name: 'chord with one note missing', scenarios: missing });
  fams.push({ name: 'chord with one note wrong', scenarios: oneWrong });

  // Right-hand notes chosen so that they are not harmonics of the left-hand notes (see ambiguousFamilies).
  const twoHands: Scenario[] = [];
  for (const root of range(36, 50, every(3))) {
    const notes = [root, root + 7, root + 27, root + 33];
    twoHands.push(wrongNotes(notes, notes.slice(0, 2), rng));
    twoHands.push(wrongNotes(notes, notes.slice(2), rng));
    twoHands.push(wrongNotes(notes, [notes[0], notes[1], notes[2] + 1, notes[3]], rng));
    twoHands.push(wrongNotes(notes, [notes[0] + 2, notes[1], notes[2], notes[3]], rng));
  }
  fams.push({ name: 'two hands: one hand missing / wrong', scenarios: twoHands });

  const tails: Scenario[] = [];
  for (const m of range(28, 100, every(4))) tails.push(ringingTail([m], rng));
  for (const root of range(43, 72, every(6))) tails.push(ringingTail([root, root + 4, root + 7], rng), ringingTail([root - 12, root, root + 7], rng));
  fams.push({ name: 'ringing tail of the same note(s)', scenarios: tails });

  const tailWrong: Scenario[] = [];
  for (const m of range(30, 98, every(3))) {
    const off = pick(rng, [-24, -19, -12, -7, -5, -2, -1, 1, 2, 4, 7, 12, 19]);
    if (inRange(m + off)) tailWrong.push(ringingThenWrong([m], [m], [m + off], pick(rng, [0.25, 0.6, 1.2]), rng));
  }
  fams.push({ name: 'same note rings, wrong key struck', scenarios: tailWrong });

  const otherRings: Scenario[] = [];
  for (const m of range(30, 98, every(3))) {
    const prev = m + pick(rng, [-12, -7, -4, -2, -1, 1, 2, 3, 5, 12]);
    const off = pick(rng, [-12, -2, -1, 1, 2, 12]);
    if (inRange(prev) && inRange(m + off) && prev !== m + off) otherRings.push(ringingThenWrong([prev], [m], [m + off], pick(rng, [0.2, 0.5]), rng));
    else if (inRange(prev)) otherRings.push(ringingThenWrong([prev], [m], [], 0.3, rng));
  }
  fams.push({ name: 'other note rings, wrong key / nothing', scenarios: otherRings });

  // Partials of two ringing notes that nearly coincide beat against each other; that must not look like a strike.
  const beats: Scenario[] = [];
  for (const m of range(36, 64, every(3))) {
    const [interval, target] = pick(rng, [[4, 28], [7, 19], [3, 31], [5, 24], [4, 40], [9, 33], [8, 36]]);
    if (inRange(m + target)) beats.push(ringingThenWrong([m, m + interval], [m + target], [], 0.3, rng));
    beats.push(ringingThenWrong([m, m + 4, m + 7], [m + pick(rng, [19, 24, 28, 31, 36])], [], 0.3, rng));
  }
  for (const sc of beats) sc.seconds = 3.5;
  fams.push({ name: 'chord rings, target on beating partials', scenarios: beats });

  const lowerAgain: Scenario[] = [];
  for (const m of range(48, 96, every(4))) {
    const d = pick(rng, [12, 12, 19, 24]);
    lowerAgain.push(ringingThenWrong([m - d], [m], [m - d], pick(rng, [0.3, 0.45, 0.8]), rng));
  }
  fams.push({ name: 'lower octave/twelfth struck twice', scenarios: lowerAgain });
  return [...fams, ...wrongTwoHandFamilies(density, seed + 100)];
}

/**
 * Notes that coincide with a low harmonic (2nd–6th) of another expected, lower note. Spectrally the
 * upper note is then indistinguishable from the lower note's own partial; such notes are accepted
 * with the lower one by design. Reported for honesty, not asserted.
 */
export function ambiguousFamilies(density: number, seed = 3): Family[] {
  const rng = makeRng(seed);
  const doubling: Scenario[] = [];
  const voicing: Scenario[] = [];
  for (const m of range(36, 72, Math.max(1, Math.round(4 / density)))) {
    doubling.push(wrongNotes([m, m + 12], [m], rng));
    doubling.push(wrongNotes([m, m + 19], [m], rng));
  }
  for (const root of range(36, 50, Math.max(1, Math.round(3 / density)))) {
    const notes = [root, root + 7, root + 28, root + 31];
    voicing.push(wrongNotes(notes, notes.slice(0, 2), rng));
  }
  return [
    { name: 'doubling at octave/twelfth left out', scenarios: doubling },
    { name: 'harmonic-series voicing, right hand left out', scenarios: voicing },
  ];
}

export function evaluate(
  families: Family[],
  cond: Condition,
  tally: Tally,
  opts: RunOptions = {},
  kind: 'positive' | 'negative' | 'ambiguous' = 'positive',
): void {
  for (const fam of families) {
    for (const sc of fam.scenarios) {
      const audio = applyMic(renderStrikes(sc.strikes, cond.sampleRate, sc.seconds, cond.renderer), cond.sampleRate, cond.mic);
      const res = runWaitMode(audio, cond.sampleRate, sc.steps, opts);
      const name = kind === 'ambiguous' ? `(ambiguous) ${fam.name}` : fam.name;
      tally.addOutcomes(name, res.outcomes, `${cond.name}: ${sc.label}`, kind !== 'positive', kind !== 'ambiguous');
    }
  }
}

/** "Both hands" steps: a left-hand note or shape plus a right-hand one, struck together. */
export const isTwoHandFamily = (name: string): boolean => /^(2H |chord both hands|tenths|ballad RH chord)/.test(name);

/** Everyday playing in the C2–C7 range without pedalled re-strikes: what recognition must get right. */
export const isCoreFamily = (name: string): boolean =>
  /^(single (C2|C3|C4|C6)|chord (RH|LH)|octaves|tenths|run 16ths@120 (detached|legato)|repeat (300|500) ms detached|note while another rings|melody over ringing bass)/.test(
    name,
  );

export interface SuiteResult {
  positives: Tally;
  negatives: Tally;
  report: string;
}

/** Runs all families under one condition and formats the result table. */
export function runSuite(cond: Condition, density: number, opts: RunOptions = {}, famFilter = ''): SuiteResult {
  const pick = (fams: Family[]) => fams.filter((f) => f.name.includes(famFilter));
  const positives = new Tally();
  const negatives = new Tally();
  evaluate(pick(positiveFamilies(density)), cond, positives, opts, 'positive');
  evaluate(pick(negativeFamilies(density)), cond, negatives, opts, 'negative');
  evaluate(pick(ambiguousFamilies(density)), cond, negatives, opts, 'ambiguous');
  const core = positives.summary(isCoreFamily);
  const all = positives.summary(() => true);
  const report =
    positives.table(`POSITIVE (rate = recall) — ${cond.name}`) +
    negatives.table(`NEGATIVE (rate = correctly rejected) — ${cond.name}`) +
    `\nSUMMARY — ${cond.name}: core recall ${core.ok}/${core.n} = ${(100 * core.rate).toFixed(1)} % ` +
    `(latency p50 ${(core.p50 * 1000).toFixed(0)} ms, p95 ${(core.p95 * 1000).toFixed(0)} ms) · all positives ${all.ok}/${all.n} = ${(100 * all.rate).toFixed(1)} % · ` +
    `false accepts ${negatives.falseAccepts}/${negatives.quietSteps} · early completions ${positives.early}/${all.n}`;
  return { positives, negatives, report };
}

export interface RetryResult {
  /** Per class: steps, and how many were recognised by the 1st, 2nd, 3rd, 4th strike. */
  rows: Map<string, { n: number; by: number[] }>;
  /** Scenarios still unrecognised after the fourth strike. */
  stuck: string[];
  wrong: Tally;
  report: string;
}

/** The same step struck up to four times, and the same wrong input made four times. */
export function runRetrySuite(cond: Condition, density: number, opts: RunOptions = {}, famFilter: string | RegExp = ''): RetryResult {
  const wanted = (name: string) => (typeof famFilter === 'string' ? name.includes(famFilter) : famFilter.test(name));
  const rows: RetryResult['rows'] = new Map();
  const stuck: string[] = [];
  for (const fam of retryFamilies(density).filter((f) => wanted(f.name))) {
    const row = { n: 0, by: [0, 0, 0, 0] };
    for (const sc of fam.scenarios) {
      const audio = applyMic(renderStrikes(sc.strikes, cond.sampleRate, sc.seconds, cond.renderer), cond.sampleRate, cond.mic);
      const out = runWaitMode(audio, cond.sampleRate, sc.steps, opts).outcomes[sc.steps.length - 1];
      row.n++;
      if (out?.kind === 'hit') for (let k = (out.attempt ?? 1) - 1; k < 4; k++) row.by[k]++;
      else stuck.push(`${cond.name}: ${fam.name}: ${sc.label} (${out?.kind ?? 'not reached'})`);
    }
    rows.set(fam.name, row);
  }
  const wrong = new Tally();
  evaluate(repeatedWrongFamilies(density).filter((f) => wanted(f.name)), cond, wrong, opts, 'negative');
  const pct = (a: number, n: number) => `${((100 * a) / Math.max(1, n)).toFixed(1)}%`.padStart(7);
  const lines = [`\nSTUCK (still unrecognised after k strikes) — ${cond.name}`, `${'case'.padEnd(52)} ${'n'.padStart(5)} ${'k=1'.padStart(7)} ${'k=2'.padStart(7)} ${'k=3'.padStart(7)} ${'k=4'.padStart(7)}`];
  for (const [name, r] of rows) lines.push(`${name.padEnd(52)} ${String(r.n).padStart(5)} ${r.by.map((b) => pct(r.n - b, r.n)).join(' ')}`);
  const report = lines.join('\n') + wrong.table(`WRONG INPUT REPEATED 4× (rate = correctly rejected) — ${cond.name}`) + `\nSUMMARY 4× wrong — ${cond.name}: false accepts ${wrong.falseAccepts}/${wrong.quietSteps}`;
  return { rows, stuck, wrong, report };
}
