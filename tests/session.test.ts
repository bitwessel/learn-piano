import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PracticeSession, type SessionOptions } from '../src/engine/session';
import { KeySource } from '../src/input/keySource';
import type {
  Hand,
  NoteEvent,
  NoteSource,
  NoteSourceEvents,
  Piano,
  RunSummary,
  SessionEvents,
  Song,
  SourceId,
  Step,
} from '../src/types';
import { Emitter } from '../src/util/emitter';

/* ───────────────────────── Fakes ───────────────────────── */

class FakeSource extends Emitter<NoteSourceEvents> implements NoteSource {
  active = true;
  arms: (number[] | null)[] = [];
  constructor(readonly id: SourceId) {
    super();
  }
  arm(notes: number[] | null): void {
    this.arms.push(notes && [...notes]);
  }
  get armed(): number[] | null {
    return this.arms.length ? this.arms[this.arms.length - 1] : null;
  }
  fire<K extends keyof NoteSourceEvents>(event: K, payload: NoteSourceEvents[K]): void {
    this.emit(event, payload);
  }
  complete(): void {
    this.fire('complete', {});
  }
}

interface Played {
  midi: number;
  duration: number;
  velocity: number | undefined;
  when: number;
  /** Clock time at which the session handed the note to the piano. */
  scheduledAt: number;
}

class FakePiano implements Piano {
  ready = true;
  played: Played[] = [];
  stopAllCalls = 0;
  load = () => Promise.resolve();
  noteOn(): void {}
  noteOff(): void {}
  play(midi: number, duration: number, velocity?: number, when?: number): void {
    this.played.push({ midi, duration, velocity, when: when ?? now(), scheduledAt: now() });
  }
  stopAll(): void {
    this.stopAllCalls++;
  }
}

/** [time, measure, [midi, hand, duration?][]] */
type StepSpec = [number, number, [number, Hand, number?][]];

function makeSong(specs: StepSpec[]): Song {
  const steps: Step[] = specs.map(([time, measure, notes], index) => ({
    index,
    time,
    measure,
    notes: notes.map(([midi, hand, duration = 0.4]): NoteEvent => ({ midi, hand, start: time, duration, measure })),
  }));
  const all = steps.flatMap((s) => s.notes);
  return {
    id: 'test-song',
    title: 'Test',
    bpm: 120,
    duration: Math.max(0, ...all.map((n) => n.start + n.duration)),
    measureCount: Math.max(0, ...steps.map((s) => s.measure)),
    steps,
    hasSheet: false,
    minMidi: Math.min(...all.map((n) => n.midi)),
    maxMidi: Math.max(...all.map((n) => n.midi)),
  };
}

/**
 * Four measures, two steps each, 0.5 s apart.
 *   idx:      0      1    2    3      4    5    6    7
 *   time:     0     .5    1   1.5     2   2.5   3   3.5
 *   measure:  1      1    2    2      3    3    4    4
 *   R:       60     62    –   64     65   67    –   72
 *   L:       48      –   50   52      –   53   55   48
 */
const SONG = makeSong([
  [0, 1, [[60, 'R'], [48, 'L']]],
  [0.5, 1, [[62, 'R']]],
  [1, 2, [[50, 'L']]],
  [1.5, 2, [[64, 'R'], [52, 'L']]],
  [2, 3, [[65, 'R']]],
  [2.5, 3, [[67, 'R'], [53, 'L']]],
  [3, 4, [[55, 'L']]],
  [3.5, 4, [[72, 'R'], [48, 'L']]],
]);

/* ───────────────────────── Fake time ───────────────────────── */

const T0 = 100;
let ms = 0;
const now = (): number => T0 + ms / 1000;

/** Moves the fake audio clock and the fake timers forward together, 1 ms at a time. */
function advance(seconds: number): void {
  const target = ms + Math.round(seconds * 1000);
  while (ms < target) {
    ms++;
    vi.advanceTimersByTime(1);
  }
}

interface Rig {
  session: PracticeSession;
  piano: FakePiano;
  midi: FakeSource;
  mic: FakeSource;
  steps: { index: number; at: number; expected: number[] }[];
  finished: RunSummary[];
  sounds: (SessionEvents['sound'] & { at: number })[];
  hits: SessionEvents['hit'][];
  wrongs: SessionEvents['wrong'][];
  stateEvents: number;
}

function rig(opts: Partial<SessionOptions> = {}, song: Song = SONG): Rig {
  const piano = new FakePiano();
  const midi = new FakeSource('midi');
  const mic = new FakeSource('mic');
  const session = new PracticeSession(song, { piano, sources: [midi, mic], clock: now, ...opts });
  const r: Rig = { session, piano, midi, mic, steps: [], finished: [], sounds: [], hits: [], wrongs: [], stateEvents: 0 };
  session.on('step', ({ step, expected }) =>
    r.steps.push({ index: step.index, at: now(), expected: expected.map((n) => n.midi) }),
  );
  session.on('finished', (summary) => r.finished.push(summary));
  session.on('sound', (sound) => r.sounds.push({ ...sound, at: now() }));
  session.on('hit', (hit) => r.hits.push(hit));
  session.on('wrong', (wrong) => r.wrongs.push(wrong));
  session.on('state', () => r.stateEvents++);
  return r;
}

beforeEach(() => {
  ms = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

/* ───────────────────────── Construction ───────────────────────── */

describe('PracticeSession basics', () => {
  it('starts paused on the first step with the documented defaults', () => {
    const { session, midi } = rig();
    expect(session.state).toEqual({
      mode: 'wait',
      hands: 'both',
      speed: 1,
      loop: null,
      playing: false,
      stepIndex: 0,
      stepCount: 8,
      completedSteps: 0,
      cleanSteps: 0,
      wrongNotes: 0,
      elapsed: 0,
      finished: false,
    });
    expect(session.currentStep?.index).toBe(0);
    expect(session.expected.map((n) => n.midi)).toEqual([60, 48]);
    expect(session.activeStepCount).toBe(8);
    expect(midi.arms).toEqual([]); // nothing is armed before play()
  });

  it('announces the first step right after construction, once listeners are attached', async () => {
    const r = rig();
    expect(r.steps).toEqual([]);
    await Promise.resolve();
    expect(r.steps).toEqual([{ index: 0, at: T0, expected: [60, 48] }]);
    expect(r.stateEvents).toBe(1);
  });

  it('applies initial settings and startStep (snapped to a playable step)', () => {
    const { session } = rig({ initial: { mode: 'listen', hands: 'right', speed: 0.5 }, startStep: 2 });
    expect(session.state).toMatchObject({ mode: 'listen', hands: 'right', speed: 0.5, stepIndex: 3 });
  });

  it('survives a song without steps', () => {
    const { session, midi } = rig({}, makeSong([]));
    expect(session.currentStep).toBeNull();
    expect(session.expected).toEqual([]);
    session.play();
    session.seekStep(3);
    session.setHands('left');
    session.restart();
    expect(session.state.playing).toBe(false);
    expect(midi.arms).toEqual([]);
  });

  it('ignores invalid arguments', () => {
    const { session } = rig();
    session.setSpeed(Number.NaN);
    session.setMode('karaoke' as never);
    session.setHands('feet' as never);
    session.seekStep(Number.NaN);
    expect(session.state).toMatchObject({ speed: 1, mode: 'wait', hands: 'both', stepIndex: 0 });
    session.setSpeed(1000);
    expect(session.state.speed).toBe(4);
  });
});

/* ───────────────────────── Skip / back ───────────────────────── */

describe('skipStep and stepBack', () => {
  it('wait mode: a skipped step counts as played but never as clean, and the next step is armed', () => {
    const r = rig();
    r.session.play();
    r.midi.complete();
    r.session.skipStep();
    expect(r.session.state).toMatchObject({ stepIndex: 2, completedSteps: 2, cleanSteps: 1, wrongNotes: 0, playing: true });
    expect(r.midi.armed).toEqual([50]);
    expect(r.mic.armed).toEqual([50]);
    // The skip does not taint the step after it.
    r.midi.complete();
    expect(r.session.state).toMatchObject({ stepIndex: 3, completedSteps: 3, cleanSteps: 2 });
    expect(r.session.summary()).toMatchObject({ steps: 2, completed: false });
    expect(r.session.summary().accuracy).toBeCloseTo(2 / 3);
  });

  it('wait mode: follows the hand selection and stays paused when skipped while paused', () => {
    const r = rig({ initial: { hands: 'right' } });
    r.session.skipStep();
    r.session.skipStep();
    expect(r.session.state).toMatchObject({ stepIndex: 3, playing: false, completedSteps: 2, cleanSteps: 0 });
    expect(r.midi.arms).toEqual([]);
  });

  it('wait mode: skipping the last step ends the run; a source completing afterwards changes nothing', () => {
    const r = rig({ startStep: 7 });
    r.session.play();
    r.session.skipStep();
    expect(r.session.state).toMatchObject({ finished: true, playing: false, cleanSteps: 0 });
    // Reaching the end on skips alone is not a completed run.
    expect(r.finished).toEqual([expect.objectContaining({ steps: 0, completed: false, accuracy: null })]);
    expect(r.midi.armed).toBeNull();
    r.midi.complete();
    r.session.skipStep();
    expect(r.finished).toHaveLength(1);
  });

  it('wait mode: a run with a skipped step still completes, with the skip held against the accuracy', () => {
    const r = rig({ startStep: 5 });
    r.session.play();
    r.midi.complete();
    r.session.skipStep();
    r.midi.complete();
    expect(r.finished).toEqual([expect.objectContaining({ steps: 2, completed: true })]);
    expect(r.finished[0].accuracy).toBeCloseTo(2 / 3);
  });

  it('wait mode: skipping past the end of a loop starts the next pass', () => {
    const r = rig({ initial: { loop: { fromMeasure: 2, toMeasure: 2 } } });
    r.session.play();
    r.session.skipStep();
    r.session.skipStep();
    expect(r.session.state).toMatchObject({ stepIndex: 2, playing: true, completedSteps: 0 });
    expect(r.finished).toHaveLength(1);
    expect(r.midi.armed).toEqual([50]);
  });

  it('stepBack returns to the previous playable step, re-arms it and keeps the stats', () => {
    const r = rig({ initial: { hands: 'left' } });
    r.session.play();
    r.midi.complete();
    r.midi.complete();
    expect(r.session.state.stepIndex).toBe(3);
    r.session.stepBack();
    expect(r.session.state).toMatchObject({ stepIndex: 2, completedSteps: 2, cleanSteps: 2, playing: true });
    expect(r.midi.armed).toEqual([50]);
    r.session.stepBack();
    r.session.stepBack(); // already on the first step
    expect(r.session.state.stepIndex).toBe(0);
  });

  it('stepBack after the end puts the last step up again', () => {
    const r = rig({ startStep: 7 });
    r.session.play();
    r.midi.complete();
    expect(r.session.state.finished).toBe(true);
    r.session.stepBack();
    expect(r.session.state).toMatchObject({ stepIndex: 7, finished: false });
  });

  it('listen mode: both move the playback position without touching the stats of a paused run', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.skipStep();
    r.session.skipStep();
    expect(r.session.state).toMatchObject({ stepIndex: 2, completedSteps: 0, finished: false });
    r.session.stepBack();
    expect(r.session.state.stepIndex).toBe(1);
    r.session.seekStep(7);
    r.session.skipStep(); // nothing after the last step
    expect(r.session.state).toMatchObject({ stepIndex: 7, finished: false });
  });
});

/* ───────────────────────── Wait mode ───────────────────────── */

describe('wait mode', () => {
  it('arms every source with the unique notes of the current step on play', () => {
    const song = makeSong([[0, 1, [[60, 'R'], [60, 'L'], [64, 'R']]]]);
    const { session, midi, mic } = rig({}, song);
    session.play();
    expect(session.state.playing).toBe(true);
    expect(midi.arms).toEqual([[60, 64]]);
    expect(mic.arms).toEqual([[60, 64]]);
  });

  it('advances immediately on complete, re-arms and emits step + state', () => {
    const r = rig();
    r.session.play();
    r.midi.complete();
    expect(r.session.state).toMatchObject({ stepIndex: 1, completedSteps: 1, cleanSteps: 1, playing: true });
    expect(r.steps).toEqual([{ index: 1, at: T0, expected: [62] }]);
    expect(r.midi.armed).toEqual([62]);
    expect(r.mic.armed).toEqual([62]);
  });

  it('re-emits hit and wrong with the source id while armed only', () => {
    const r = rig();
    r.midi.fire('hit', { midi: 60 });
    r.midi.fire('wrong', { midi: 61 });
    expect(r.hits).toEqual([]);
    expect(r.wrongs).toEqual([]);
    r.session.play();
    r.midi.fire('hit', { midi: 60 });
    r.mic.fire('hit', { midi: 48 });
    r.midi.fire('wrong', { midi: 61 });
    expect(r.hits).toEqual([
      { midi: 60, source: 'midi' },
      { midi: 48, source: 'mic' },
    ]);
    expect(r.wrongs).toEqual([{ midi: 61, source: 'midi' }]);
    expect(r.session.state.wrongNotes).toBe(1);
  });

  it('counts a step as clean only when no wrong note preceded it', () => {
    const r = rig();
    r.session.play();
    r.midi.fire('wrong', { midi: 61 });
    r.midi.fire('wrong', { midi: 63 });
    r.midi.complete();
    r.midi.complete();
    expect(r.session.state).toMatchObject({ completedSteps: 2, cleanSteps: 1, wrongNotes: 2 });
  });

  it('never double-advances when the mic echoes a step a key source just completed', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [0.5, 1, [[60, 'R']]],
      [1, 1, [[60, 'R']]],
    ]);
    const r = rig({}, song);
    r.session.play();
    r.midi.complete();
    advance(0.08); // the mic now hears the very same key press
    r.mic.complete();
    expect(r.session.state.stepIndex).toBe(1);
    // … and gets a fresh round, so it can still complete this step later
    expect(r.mic.arms).toEqual([[60], [60], [60]]);
    expect(r.midi.arms).toEqual([[60], [60]]);
    advance(0.4);
    r.mic.complete();
    expect(r.session.state.stepIndex).toBe(2);
  });

  it('with real key sources, one key press completes one step even if two sources see notes', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [0.5, 1, [[60, 'R']]],
    ]);
    const midi = new KeySource('midi');
    const virtual = new KeySource('virtual');
    const session = new PracticeSession(song, { piano: new FakePiano(), sources: [midi, virtual], clock: now });
    session.play();
    midi.noteOn(60);
    expect(session.state.stepIndex).toBe(1);
    midi.noteOff(60);
    expect(session.state.stepIndex).toBe(1);
    virtual.noteOn(60);
    expect(session.state).toMatchObject({ finished: true, completedSteps: 2, wrongNotes: 0 });
  });

  it('ignores a complete emitted synchronously from inside arm()', () => {
    const eager = new FakeSource('virtual');
    eager.arm = function (notes) {
      this.arms.push(notes);
      if (notes) this.complete();
    };
    const r = rig({ sources: [eager] });
    r.session.play();
    expect(r.session.state.stepIndex).toBe(0);
    eager.complete();
    expect(r.session.state.stepIndex).toBe(1);
  });

  it('ignores completions while paused and disarms on pause', () => {
    const r = rig();
    r.session.play();
    r.session.pause();
    expect(r.midi.armed).toBeNull();
    expect(r.mic.armed).toBeNull();
    r.midi.complete();
    r.midi.fire('wrong', { midi: 99 });
    expect(r.session.state).toMatchObject({ stepIndex: 0, completedSteps: 0, wrongNotes: 0, playing: false });
    r.session.play();
    expect(r.midi.armed).toEqual([60, 48]);
  });

  it('toggle switches between play and pause', () => {
    const { session } = rig();
    session.toggle();
    expect(session.state.playing).toBe(true);
    session.toggle();
    expect(session.state.playing).toBe(false);
  });

  it('seek re-arms with the new step and a later complete advances from there', () => {
    const r = rig();
    r.session.play();
    r.session.seekStep(5);
    expect(r.midi.armed).toEqual([67, 53]);
    expect(r.steps[r.steps.length - 1]).toMatchObject({ index: 5 });
    r.midi.complete();
    expect(r.session.state.stepIndex).toBe(6);
  });

  it('seek while paused moves without arming and clamps out-of-range indices', () => {
    const r = rig();
    r.session.seekStep(999);
    expect(r.session.state.stepIndex).toBe(7);
    r.session.seekStep(-5);
    expect(r.session.state.stepIndex).toBe(0);
    expect(r.midi.arms).toEqual([]);
  });

  it('re-arms a source that becomes active mid-step, but not on every status update', () => {
    const r = rig();
    r.mic.active = false;
    const late = new FakeSource('mic');
    late.active = false;
    const session = new PracticeSession(SONG, { piano: r.piano, sources: [late], clock: now });
    session.play();
    expect(late.arms).toEqual([[60, 48]]);
    late.fire('status', { active: true, label: 'Microphone' });
    expect(late.arms).toEqual([[60, 48], [60, 48]]);
    late.fire('status', { active: true, label: 'Microphone (USB)' });
    expect(late.arms).toHaveLength(2);
    session.pause();
    late.fire('status', { active: false, label: 'off' });
    late.fire('status', { active: true, label: 'on' });
    expect(late.armed).toBeNull();
  });

  it('finishes at the end: summary, stops, disarms; play() starts over', () => {
    const r = rig();
    r.session.play();
    for (let i = 0; i < 7; i++) {
      advance(1);
      r.midi.complete();
    }
    r.midi.fire('wrong', { midi: 30 });
    advance(1);
    r.midi.complete();

    expect(r.finished).toEqual([
      {
        songId: 'test-song',
        mode: 'wait',
        hands: 'both',
        loop: null,
        steps: 8,
        accuracy: 7 / 8,
        seconds: 8,
        completed: true,
      },
    ]);
    expect(r.session.state).toMatchObject({ playing: false, finished: true, stepIndex: 7, completedSteps: 8 });
    expect(r.midi.armed).toBeNull();
    r.midi.complete(); // stale
    expect(r.finished).toHaveLength(1);
    expect(r.session.summary()).toMatchObject({ completed: true, steps: 8 });

    r.steps.length = 0;
    r.session.play();
    expect(r.session.state).toMatchObject({
      playing: true,
      finished: false,
      stepIndex: 0,
      completedSteps: 0,
      cleanSteps: 0,
      wrongNotes: 0,
      elapsed: 0,
    });
    expect(r.steps).toEqual([{ index: 0, at: now(), expected: [60, 48] }]);
    expect(r.midi.armed).toEqual([60, 48]);
  });

  it('reports accuracy null when every step was completed by the mic', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [0.5, 1, [[62, 'R']]],
    ]);
    const viaMic = rig({}, song);
    viaMic.session.play();
    viaMic.mic.complete();
    viaMic.mic.complete();
    expect(viaMic.finished[0]).toMatchObject({ steps: 2, accuracy: null, completed: true });

    const mixed = rig({}, song);
    mixed.session.play();
    mixed.mic.complete();
    mixed.midi.complete();
    expect(mixed.finished[0].accuracy).toBe(1);
  });

  it('elapsed only counts time while playing', () => {
    const { session } = rig();
    advance(5);
    expect(session.state.elapsed).toBe(0);
    session.play();
    advance(2);
    expect(session.state.elapsed).toBeCloseTo(2, 6);
    session.pause();
    advance(10);
    expect(session.state.elapsed).toBeCloseTo(2, 6);
    session.play();
    advance(1.5);
    expect(session.state.elapsed).toBeCloseTo(3.5, 6);
    expect(session.summary()).toMatchObject({ completed: false, steps: 0, accuracy: null });
    expect(session.summary().seconds).toBeCloseTo(3.5, 6);
  });

  it('restart resets the stats, goes to the first step and keeps playing', () => {
    const r = rig();
    r.session.play();
    r.midi.fire('wrong', { midi: 1 });
    r.midi.complete();
    r.midi.complete();
    advance(3);
    r.session.restart();
    expect(r.session.state).toMatchObject({
      playing: true,
      stepIndex: 0,
      completedSteps: 0,
      cleanSteps: 0,
      wrongNotes: 0,
      elapsed: 0,
    });
    expect(r.midi.armed).toEqual([60, 48]);
    r.session.pause();
    r.session.seekStep(4);
    r.session.restart();
    expect(r.session.state).toMatchObject({ playing: false, stepIndex: 0 });
    expect(r.midi.armed).toBeNull();
  });

  it('dispose disarms, unsubscribes and makes every method a no-op', () => {
    const r = rig();
    r.session.play();
    r.session.dispose();
    expect(r.midi.armed).toBeNull();
    const events = r.stateEvents;
    r.midi.complete();
    r.session.play();
    r.session.seekStep(3);
    r.session.setMode('listen');
    advance(1);
    expect(r.session.state).toMatchObject({ playing: false, stepIndex: 0, mode: 'wait' });
    expect(r.stateEvents).toBe(events);
    expect(r.piano.played).toEqual([]);
  });

  it('a disposed, never-played session leaves the sources alone', () => {
    const r = rig();
    r.session.dispose();
    expect(r.midi.arms).toEqual([]);
  });

  it('stays consistent when a listener pauses from inside an event', () => {
    const r = rig();
    r.session.on('step', () => r.session.pause());
    r.session.play();
    r.midi.complete();
    expect(r.session.state).toMatchObject({ stepIndex: 1, playing: false });
    expect(r.midi.armed).toBeNull();
    r.midi.complete();
    expect(r.session.state.stepIndex).toBe(1);
  });
});

/* ───────────────────────── Hands ───────────────────────── */

describe('hand modes', () => {
  it('right hand: arms only right-hand notes and skips steps without any', () => {
    const r = rig({ initial: { hands: 'right' } });
    expect(r.session.activeStepCount).toBe(6);
    r.session.play();
    const visited: number[] = [r.session.state.stepIndex];
    const armed: (number[] | null)[] = [r.midi.armed];
    while (!r.session.state.finished) {
      r.midi.complete();
      if (r.session.state.finished) break;
      visited.push(r.session.state.stepIndex);
      armed.push(r.midi.armed);
    }
    expect(visited).toEqual([0, 1, 3, 4, 5, 7]);
    expect(armed).toEqual([[60], [62], [64], [65], [67], [72]]);
    expect(r.finished[0]).toMatchObject({ hands: 'right', steps: 6, accuracy: 1 });
  });

  it('left hand: skips right-only steps, also for the starting step', () => {
    const r = rig({ initial: { hands: 'left' }, startStep: 1 });
    expect(r.session.state.stepIndex).toBe(2);
    expect(r.session.expected.map((n) => n.midi)).toEqual([50]);
    r.session.play();
    r.midi.complete();
    expect(r.session.state.stepIndex).toBe(3);
    expect(r.midi.armed).toEqual([52]);
  });

  it('does not count the other hand of the current step as a wrong note', () => {
    const r = rig({ initial: { hands: 'right' } });
    r.session.play();
    r.midi.fire('wrong', { midi: 48 }); // the left-hand note of step 0
    expect(r.session.state.wrongNotes).toBe(0);
    r.midi.fire('wrong', { midi: 49 });
    expect(r.session.state.wrongNotes).toBe(1);
  });

  it('changing hands mid-step re-arms, snaps forward and starts a new run', () => {
    const r = rig();
    r.session.play();
    r.midi.complete();
    r.midi.complete(); // now on step 2 (left hand only)
    advance(2);
    r.session.setHands('right');
    expect(r.session.state).toMatchObject({ hands: 'right', stepIndex: 3, playing: true, completedSteps: 0, elapsed: 0 });
    expect(r.midi.armed).toEqual([64]);
    expect(r.steps[r.steps.length - 1]).toEqual({ index: 3, at: now(), expected: [64] });
  });

  it('a hand with nothing to play cannot be started', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [1, 1, [[62, 'R']]],
    ]);
    const r = rig({}, song);
    r.session.play();
    r.session.setHands('left');
    expect(r.session.state.playing).toBe(false);
    expect(r.session.activeStepCount).toBe(0);
    expect(r.session.expected).toEqual([]);
    r.session.play();
    expect(r.session.state.playing).toBe(false);
    r.session.setHands('both');
    r.session.play();
    expect(r.midi.armed).toEqual([60]);
  });
});

/* ───────────────────────── Loop ───────────────────────── */

describe('loop (wait mode)', () => {
  it('restricts to the measure range, emits finished per pass and keeps going with fresh stats', () => {
    const r = rig({ initial: { loop: { fromMeasure: 2, toMeasure: 3 } } });
    expect(r.session.state).toMatchObject({ loop: { fromMeasure: 2, toMeasure: 3 }, stepIndex: 2 });
    expect(r.session.activeStepCount).toBe(4);
    r.session.play();
    r.midi.fire('wrong', { midi: 20 });
    for (let i = 0; i < 4; i++) {
      advance(1);
      r.midi.complete();
    }
    expect(r.finished).toEqual([
      {
        songId: 'test-song',
        mode: 'wait',
        hands: 'both',
        loop: { fromMeasure: 2, toMeasure: 3 },
        steps: 4,
        accuracy: 0.75,
        seconds: 4,
        completed: true,
      },
    ]);
    expect(r.session.state).toMatchObject({
      playing: true,
      finished: false,
      stepIndex: 2,
      completedSteps: 0,
      cleanSteps: 0,
      wrongNotes: 0,
      elapsed: 0,
    });
    expect(r.midi.armed).toEqual([50]);

    for (let i = 0; i < 4; i++) r.midi.complete();
    expect(r.finished).toHaveLength(2);
    expect(r.finished[1]).toMatchObject({ steps: 4, accuracy: 1 });
  });

  it('normalises reversed, fractional and out-of-range loops', () => {
    const { session } = rig();
    session.setLoop({ fromMeasure: 3, toMeasure: 2 });
    expect(session.state.loop).toEqual({ fromMeasure: 2, toMeasure: 3 });
    session.setLoop({ fromMeasure: -4, toMeasure: 1.4 });
    expect(session.state.loop).toEqual({ fromMeasure: 1, toMeasure: 1 });
    session.setLoop({ fromMeasure: 3, toMeasure: 99 });
    expect(session.state.loop).toEqual({ fromMeasure: 3, toMeasure: 4 });
    session.setLoop({ fromMeasure: 50, toMeasure: 60 });
    expect(session.state.loop).toEqual({ fromMeasure: 4, toMeasure: 4 });
    session.setLoop({ fromMeasure: Number.NaN, toMeasure: 2 });
    expect(session.state.loop).toBeNull();
    session.setLoop(null);
    expect(session.state.loop).toBeNull();
  });

  it('treats a range without playable steps as no loop, and picks it up once it becomes playable', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [1, 2, [[48, 'L']]],
      [2, 3, [[62, 'R']]],
    ]);
    const r = rig({ initial: { hands: 'right', loop: { fromMeasure: 2, toMeasure: 2 } } }, song);
    expect(r.session.state.loop).toBeNull();
    expect(r.session.activeStepCount).toBe(2);
    r.session.play();
    r.midi.complete();
    r.midi.complete();
    expect(r.finished[0]).toMatchObject({ loop: null, steps: 2, completed: true });
    expect(r.session.state.finished).toBe(true);

    r.session.setHands('left');
    expect(r.session.state).toMatchObject({ loop: { fromMeasure: 2, toMeasure: 2 }, stepIndex: 1 });
  });

  it('setting a loop while playing jumps into the range and re-arms; clearing it continues to the end', () => {
    const r = rig();
    r.session.play();
    r.session.setLoop({ fromMeasure: 3, toMeasure: 3 });
    expect(r.session.state.stepIndex).toBe(4);
    expect(r.midi.armed).toEqual([65]);
    r.midi.complete();
    r.midi.complete();
    expect(r.finished).toHaveLength(1);
    expect(r.session.state.stepIndex).toBe(4);
    r.midi.complete();
    r.session.setLoop(null);
    expect(r.session.state).toMatchObject({ stepIndex: 5, loop: null, playing: true });
    r.midi.complete();
    expect(r.session.state.stepIndex).toBe(6);
  });

  it('seek outside the loop snaps into it', () => {
    const { session } = rig({ initial: { loop: { fromMeasure: 2, toMeasure: 3 } } });
    session.seekStep(0);
    expect(session.state.stepIndex).toBe(2);
    session.seekStep(7);
    expect(session.state.stepIndex).toBe(2);
    session.seekStep(4);
    expect(session.state.stepIndex).toBe(4);
  });

  it('a one-step loop re-arms the same step after each completion', () => {
    const song = makeSong([
      [0, 1, [[60, 'R']]],
      [1, 2, [[62, 'R']]],
    ]);
    const r = rig({ initial: { loop: { fromMeasure: 2, toMeasure: 2 } } }, song);
    r.session.play();
    r.midi.complete();
    r.midi.complete();
    expect(r.finished).toHaveLength(2);
    expect(r.midi.arms).toEqual([[62], [62], [62]]);
    expect(r.session.state).toMatchObject({ stepIndex: 1, playing: true });
  });

  it('re-sending the same loop does not reset the run', () => {
    const r = rig({ initial: { loop: { fromMeasure: 1, toMeasure: 2 } } });
    r.session.play();
    r.midi.complete();
    r.session.setLoop({ fromMeasure: 2, toMeasure: 1 });
    expect(r.session.state).toMatchObject({ completedSteps: 1, stepIndex: 1 });
  });
});

/* ───────────────────────── Listen mode ───────────────────────── */

/** Clock time (relative to T0) at which each midi note was scheduled to sound. */
const whens = (piano: FakePiano, midi?: number): number[] =>
  piano.played.filter((p) => midi === undefined || p.midi === midi).map((p) => +(p.when - T0).toFixed(4));

describe('listen mode', () => {
  it('schedules notes shortly ahead on the audio clock, at exact song times', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(4.5);

    const lead = 0.05;
    expect(whens(r.piano, 60)).toEqual([lead]);
    expect(whens(r.piano, 62)).toEqual([0.5 + lead]);
    expect(whens(r.piano, 50)).toEqual([1 + lead]);
    expect(whens(r.piano, 72)).toEqual([3.5 + lead]);
    expect(r.piano.played).toHaveLength(12);
    for (const p of r.piano.played) {
      const ahead = p.when - p.scheduledAt;
      expect(ahead).toBeGreaterThan(0); // never late
      expect(ahead).toBeLessThanOrEqual(0.12 + 1e-9); // never further ahead than the look-ahead window
      expect(p.duration).toBeCloseTo(0.4, 9);
    }
    expect(r.piano.played.find((p) => p.midi === 60)!.velocity).toBeGreaterThan(
      r.piano.played.find((p) => p.midi === 48 && p.when < T0 + 1)!.velocity!,
    );
  });

  it('emits step at each step time and sound on/off per note', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    expect(r.session.state.playing).toBe(true);
    advance(0.6);

    expect(r.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(r.steps[0].at - T0).toBeGreaterThanOrEqual(0.05 - 0.0051);
    expect(r.steps[0].at - T0).toBeLessThanOrEqual(0.05 + 0.001);
    expect(r.steps[1].at - T0).toBeGreaterThanOrEqual(0.55 - 0.0051);
    expect(r.steps[1].at - T0).toBeLessThanOrEqual(0.55 + 0.001);
    expect(r.session.state).toMatchObject({ stepIndex: 1, completedSteps: 2 });

    const brief = r.sounds.map((s) => `${s.on ? '+' : '-'}${s.hand}${s.midi}`);
    expect(brief).toEqual(['+R60', '+L48', '-R60', '-L48', '+R62']);
    // keys lift a little before the note's full length so repeated notes re-strike visibly
    const off = r.sounds.find((s) => !s.on)!;
    expect(off.at - T0).toBeGreaterThan(0.05 + 0.3);
    expect(off.at - T0).toBeLessThan(0.05 + 0.4);
  });

  it('finishes when the last note has ended, lets it ring and resets on the next play', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(3.94);
    expect(r.finished).toEqual([]);
    expect(r.session.state.playing).toBe(true);
    advance(0.02); // last note: 3.5 + 0.4, plus 50 ms lead-in
    expect(r.finished).toHaveLength(1);
    expect(r.finished[0]).toMatchObject({ mode: 'listen', steps: 8, accuracy: null, completed: true, loop: null });
    expect(r.finished[0].seconds).toBeCloseTo(3.95, 1);
    expect(r.session.state).toMatchObject({ playing: false, finished: true, stepIndex: 7 });
    expect(r.piano.stopAllCalls).toBe(0);
    expect(r.sounds.filter((s) => s.on).length).toBe(r.sounds.filter((s) => !s.on).length);

    const before = r.piano.played.length;
    advance(2);
    expect(r.piano.played).toHaveLength(before); // transport really stopped

    r.session.play();
    expect(r.session.state).toMatchObject({ playing: true, finished: false, stepIndex: 0, completedSteps: 0 });
    advance(0.2);
    expect(r.piano.played.slice(before).map((p) => p.midi)).toEqual([60, 48]);
  });

  it('honours the hand mode', () => {
    const r = rig({ initial: { mode: 'listen', hands: 'left' } });
    r.session.play();
    advance(4.5);
    expect(r.piano.played.map((p) => p.midi)).toEqual([48, 50, 52, 53, 55, 48]);
    expect(r.steps.map((s) => s.index)).toEqual([0, 2, 3, 5, 6, 7]);
    expect(r.steps[2].expected).toEqual([52]);
    expect(r.sounds.every((s) => s.hand === 'L')).toBe(true);
    expect(r.finished[0]).toMatchObject({ hands: 'left', steps: 6 });
  });

  it('scales timing and durations with 1/speed', () => {
    const r = rig({ initial: { mode: 'listen', speed: 0.5 } });
    r.session.play();
    advance(2.5);
    expect(whens(r.piano, 62)).toEqual([1.05]);
    expect(whens(r.piano, 50)).toEqual([2.05]);
    expect(r.piano.played[0].duration).toBeCloseTo(0.8, 9);
  });

  it('keeps the position continuous when the speed changes mid-playback', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.75); // song position 0.70
    r.session.setSpeed(0.5);
    advance(6);

    // The change takes effect at the scheduling horizon (≤ 120 ms later), so the
    // step at song time 1.0 lands between "changed at the horizon" and "changed instantly".
    const [at1] = whens(r.piano, 50);
    expect(at1).toBeGreaterThanOrEqual(0.75 + 0.12 + (0.3 - 0.12) / 0.5 - 1e-6);
    expect(at1).toBeLessThanOrEqual(0.75 + 0.3 / 0.5 + 1e-6);
    // From then on steps are exactly 0.5 / 0.5 = 1 s apart.
    const [at2] = whens(r.piano, 64);
    const [at3] = whens(r.piano, 65);
    expect(at2 - at1).toBeCloseTo(1, 6);
    expect(at3 - at2).toBeCloseTo(1, 6);
    expect(r.piano.played.find((p) => p.midi === 64)!.duration).toBeCloseTo(0.8, 9);
    // nothing was played twice or skipped
    expect(r.steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('speeding up never reorders steps that were already scheduled', () => {
    const song = makeSong(Array.from({ length: 40 }, (_, i): StepSpec => [i * 0.02, 1, [[60 + (i % 12), 'R', 0.02]]]));
    const r = rig({ initial: { mode: 'listen', speed: 0.25 } }, song);
    r.session.play();
    advance(0.5);
    r.session.setSpeed(4);
    advance(3);
    const times = r.piano.played.map((p) => p.when);
    expect(times).toHaveLength(40);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(r.steps.map((s) => s.index)).toEqual(Array.from({ length: 40 }, (_, i) => i));
  });

  it('pause silences, stops scheduling and resume continues from the same position', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.75); // song position 0.70; step 1 (0.5 s, 0.4 s long) is still sounding
    r.session.pause();
    expect(r.piano.stopAllCalls).toBe(1);
    expect(r.session.state).toMatchObject({ playing: false, stepIndex: 1 });
    expect(r.sounds[r.sounds.length - 1]).toMatchObject({ midi: 62, on: false });
    expect(r.session.state.elapsed).toBeCloseTo(0.75, 6);

    const played = r.piano.played.length;
    advance(5);
    expect(r.piano.played).toHaveLength(played);
    expect(r.session.state.elapsed).toBeCloseTo(0.75, 6);

    r.session.play();
    const resumedAt = now() - T0;
    advance(1);
    // 0.30 s of song time were left until step 2, plus the 50 ms lead-in
    expect(whens(r.piano, 50)).toEqual([+(resumedAt + 0.3 + 0.05).toFixed(4)]);
    expect(whens(r.piano, 62)).toHaveLength(1); // the step before the pause is not replayed
    expect(r.steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
  });

  it('pausing inside the look-ahead window does not lose the note that was already scheduled', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.5); // step 1 sounds at 0.55 and has already been handed to the piano
    expect(whens(r.piano, 62)).toEqual([0.55]);
    r.session.pause();
    advance(1);
    r.session.play();
    const resumedAt = now() - T0;
    advance(0.3);
    expect(whens(r.piano, 62)).toEqual([0.55, +(resumedAt + 0.05 + 0.05).toFixed(4)]);
  });

  it('seek while playing restarts the transport at the new step', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.3);
    r.session.seekStep(6);
    const soughtAt = now() - T0;
    expect(r.piano.stopAllCalls).toBe(1);
    expect(r.steps[r.steps.length - 1].index).toBe(6);
    advance(0.4);
    expect(whens(r.piano, 55)).toEqual([+(soughtAt + 0.05).toFixed(4)]);
    expect(r.piano.played.some((p) => p.midi === 62)).toBe(false);
  });

  it('loops: wraps at the end of the range, emits finished per pass and keeps time', () => {
    // measures 2–3 = steps 2..5 (song 1.0 … 2.5); the next onset (3.0) marks the end of the range
    const r = rig({ initial: { mode: 'listen', loop: { fromMeasure: 2, toMeasure: 3 } } });
    r.session.play();
    advance(5);
    expect(whens(r.piano, 50)).toEqual([0.05, 2.05, 4.05]);
    expect(whens(r.piano, 67)).toEqual([1.55, 3.55]);
    expect(r.finished).toHaveLength(2);
    expect(r.finished[0]).toMatchObject({ steps: 4, completed: true, loop: { fromMeasure: 2, toMeasure: 3 } });
    expect(r.finished[0].seconds).toBeCloseTo(2.05, 1);
    expect(r.finished[1].seconds).toBeCloseTo(2, 1);
    expect(r.session.state).toMatchObject({ playing: true, finished: false });
    expect(r.session.state.completedSteps).toBe(r.steps.length - 8);
    expect(r.steps.map((s) => s.index).slice(0, 9)).toEqual([2, 3, 4, 5, 2, 3, 4, 5, 2]);
    expect(r.piano.played.every((p) => [50, 64, 52, 65, 67, 53].includes(p.midi))).toBe(true);
  });

  it('keeps rests of the practised hand inside a loop pass', () => {
    // right hand in measures 2–3 plays at 1.5, 2.0, 2.5; the range still spans 1.0 … 3.0
    const r = rig({ initial: { mode: 'listen', hands: 'right', loop: { fromMeasure: 2, toMeasure: 3 } } });
    r.session.play();
    advance(4.5);
    const first = whens(r.piano, 64);
    expect(first).toEqual([0.05, 2.05, 4.05]);
  });

  it('pause/resume across a loop boundary keeps the position', () => {
    const r = rig({ initial: { mode: 'listen', loop: { fromMeasure: 2, toMeasure: 3 } } });
    r.session.play();
    advance(1.95); // 1.90 s into a 2 s pass; the wrap is already scheduled
    r.session.pause();
    expect(r.finished).toHaveLength(0);
    advance(3);
    r.session.play();
    const resumedAt = now() - T0;
    advance(0.5);
    expect(r.finished).toHaveLength(1);
    expect(whens(r.piano, 50).pop()).toBeCloseTo(resumedAt + 0.05 + 0.1, 4);
  });

  it('delays the music instead of bunching notes after a timer stall', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.3);
    ms += 3000; // main thread frozen / tab throttled: the clock runs on, timers don't
    advance(1.5);
    for (const p of r.piano.played) expect(p.when).toBeGreaterThan(p.scheduledAt);
    const after = r.piano.played.filter((p) => p.scheduledAt > T0 + 3);
    expect(after.length).toBeGreaterThanOrEqual(2);
    expect(after[1].when - after[0].when).toBeGreaterThanOrEqual(0.5 - 1e-6);
  });

  it('switching mode pauses, disarms/silences and starts a new run at the same step', () => {
    const r = rig();
    r.session.play();
    r.midi.complete();
    r.session.setMode('listen');
    expect(r.session.state).toMatchObject({ mode: 'listen', playing: false, stepIndex: 1, completedSteps: 0 });
    expect(r.midi.armed).toBeNull();
    r.midi.complete(); // stale completion after the mode change
    expect(r.session.state.stepIndex).toBe(1);

    r.session.play();
    expect(r.midi.armed).toBeNull(); // sources stay disarmed while listening
    advance(0.2);
    expect(r.piano.played.map((p) => p.midi)).toEqual([62]);
    r.session.setMode('wait');
    expect(r.piano.stopAllCalls).toBe(1);
    expect(r.session.state).toMatchObject({ mode: 'wait', playing: false });
    const played = r.piano.played.length;
    advance(2);
    expect(r.piano.played).toHaveLength(played);
    r.session.play();
    expect(r.midi.armed).toEqual([62]);
  });

  it('changing hands while playing continues from the current position', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.75);
    r.session.setHands('right');
    const changedAt = now() - T0;
    advance(1.2);
    expect(r.session.state.playing).toBe(true);
    // song position 0.70 → next right-hand step is at 1.5
    expect(whens(r.piano, 64)).toEqual([+(changedAt + 0.05 + 0.8).toFixed(4)]);
    expect(r.piano.played.some((p) => p.midi === 50)).toBe(false);
  });

  it('dispose stops the transport', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.play();
    advance(0.2);
    r.session.dispose();
    const played = r.piano.played.length;
    advance(3);
    expect(r.piano.played).toHaveLength(played);
    expect(r.piano.stopAllCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a listener that pauses from inside a step event stops cleanly', () => {
    const r = rig({ initial: { mode: 'listen' } });
    r.session.on('step', ({ step }) => {
      if (step.index === 1) r.session.pause();
    });
    r.session.play();
    advance(2);
    expect(r.session.state).toMatchObject({ playing: false, stepIndex: 1 });
    expect(r.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
