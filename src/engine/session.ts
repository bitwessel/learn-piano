import { getAudioContext, resumeAudio } from '../audio/context';
import type {
  Hand,
  HandMode,
  LoopRange,
  NoteEvent,
  NoteSource,
  Piano,
  PracticeMode,
  RunSummary,
  SessionEvents,
  SessionState,
  Song,
  Step,
} from '../types';
import { Emitter } from '../util/emitter';

const TICK_MS = 25;
/** How far ahead of the audio clock notes are handed to the piano. */
const LOOKAHEAD = 0.12;
/** Delay before the first note after play/seek, so it is never scheduled in the past. */
const LEAD_IN = 0.05;
/** Timers are coarser than the audio clock: UI events may fire this much early rather than a whole tick late. */
const EARLY = 0.005;
/** After a key source completes a step, the mic still hears that same note for a moment. */
const ECHO_MS = 300;
const MIN_SPEED = 0.1;
const MAX_SPEED = 4;
const MIN_NOTE_SECONDS = 0.08;
/** Melody slightly above the accompaniment. */
const LISTEN_VELOCITY: Record<Hand, number> = { R: 0.75, L: 0.62 };
const HAND_OF: Record<HandMode, Hand | null> = { left: 'L', right: 'R', both: null };

export interface SessionOptions {
  piano: Piano;
  sources: NoteSource[];
  /** Seconds; defaults to the shared AudioContext's currentTime. */
  clock?: () => number;
  initial?: Partial<Pick<SessionState, 'mode' | 'hands' | 'speed' | 'loop'>>;
  startStep?: number;
}

interface Timed {
  t: number;
  fire: () => void;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Index of the first element ≥ target in an ascending array. */
function lowerBound(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Drives one song: "wait" mode arms the note sources with the next step and
 * advances when one of them reports it complete; "listen" mode plays the song
 * through the piano with a look-ahead scheduler.
 */
export class PracticeSession extends Emitter<SessionEvents> {
  private readonly song: Song;
  private readonly piano: Piano;
  private readonly sources: NoteSource[];
  private readonly clock: () => number;
  private readonly usesAudioClock: boolean;
  private readonly unsubscribe: (() => void)[] = [];
  private readonly sourceActive = new Map<NoteSource, boolean>();
  private disposed = false;

  private mode: PracticeMode = 'wait';
  private hands: HandMode = 'both';
  private speed = 1;
  /** What the user asked for (normalised); `loop` is null while that range has nothing to play. */
  private requestedLoop: LoopRange | null = null;
  private loop: LoopRange | null = null;
  private playing = false;
  private finished = false;
  private stepIndex = 0;

  /** Steps the current hand mode and loop leave to play, ascending. */
  private active: number[] = [];
  /** Song time where a pass starts, and its length (both at 100 % speed). */
  private rangeStart = 0;
  private passLength = 0;

  private completed = 0;
  private clean = 0;
  private wrong = 0;
  /** Steps of this run the player moved past without playing them (part of `completed`). */
  private skipped = 0;
  private stepDirty = false;
  /** A step of this run was completed by a source that can tell wrong notes (i.e. not the mic). */
  private keyCompleted = false;
  private elapsedBase = 0;
  private playSince = 0;

  /* wait mode */
  private armed = false; // the sources hold notes from us
  private awaiting = false; // … and the first `complete` will still be accepted
  private arming = false;
  private echoUntil = 0; // performance.now() timestamp

  /* listen mode transport. `v` is song time relative to rangeStart, growing by passLength per loop pass. */
  private timer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Timed[] = [];
  private cursor = 0;
  private passOffset = 0;
  private anchorV = 0;
  private anchorClock = 0;
  private minV = 0;
  private horizon = 0;
  private endQueued = false;
  /** Song time at which listen mode was interrupted, to continue from the exact spot. */
  private resumePos: number | null = null;
  private readonly sounding = new Map<string, { note: NoteEvent; count: number }>();

  constructor(song: Song, opts: SessionOptions) {
    super();
    this.song = song;
    this.piano = opts.piano;
    this.sources = opts.sources;
    this.usesAudioClock = !opts.clock;
    this.clock = opts.clock ?? (() => getAudioContext().currentTime);

    const initial = opts.initial ?? {};
    if (initial.mode === 'wait' || initial.mode === 'listen') this.mode = initial.mode;
    if (initial.hands && initial.hands in HAND_OF) this.hands = initial.hands;
    if (Number.isFinite(initial.speed)) this.speed = clamp(initial.speed!, MIN_SPEED, MAX_SPEED);
    this.requestedLoop = this.normaliseLoop(initial.loop ?? null);
    this.recompute();
    this.stepIndex = this.snap(opts.startStep ?? 0);

    for (const source of this.sources) {
      this.sourceActive.set(source, source.active);
      this.unsubscribe.push(
        source.on('complete', () => this.onComplete(source)),
        source.on('hit', ({ midi }) => {
          if (this.awaiting) this.emit('hit', { midi, source: source.id });
        }),
        source.on('wrong', ({ midi }) => this.onWrong(source, midi)),
        source.on('status', ({ active }) => this.onStatus(source, active)),
      );
    }

    // Nobody can be subscribed yet while the constructor runs.
    queueMicrotask(() => {
      if (!this.disposed) this.announce();
    });
  }

  /* ───────────────────────── Public surface ───────────────────────── */

  /** Snapshot; `elapsed` is live, so re-read it for a running timer. */
  get state(): SessionState {
    return {
      mode: this.mode,
      hands: this.hands,
      speed: this.speed,
      loop: this.loop && { ...this.loop },
      playing: this.playing,
      stepIndex: this.stepIndex,
      stepCount: this.song.steps.length,
      completedSteps: this.completed,
      cleanSteps: this.clean,
      wrongNotes: this.wrong,
      elapsed: this.elapsedNow(),
      finished: this.finished,
    };
  }

  get currentStep(): Step | null {
    return this.song.steps[this.stepIndex] ?? null;
  }

  /** Notes of the current step for the selected hand(s). */
  get expected(): NoteEvent[] {
    const step = this.currentStep;
    return step ? this.expectedOf(step) : [];
  }

  /** Number of steps one run covers with the current hand mode and loop (progress denominator). */
  get activeStepCount(): number {
    return this.active.length;
  }

  /** Summary of the run so far, e.g. to record practice time when the player leaves mid-song. */
  summary(): RunSummary {
    return this.summarise(this.finished);
  }

  setMode(mode: PracticeMode): void {
    if (this.disposed || mode === this.mode || (mode !== 'wait' && mode !== 'listen')) return;
    this.stopPlaying();
    this.mode = mode;
    this.resumePos = null;
    this.startNewRun();
    this.announce();
  }

  setHands(hands: HandMode): void {
    if (this.disposed || hands === this.hands || !(hands in HAND_OF)) return;
    this.reconfigure(() => (this.hands = hands));
  }

  setLoop(loop: LoopRange | null): void {
    if (this.disposed) return;
    const next = this.normaliseLoop(loop);
    const prev = this.requestedLoop;
    if (next?.fromMeasure === prev?.fromMeasure && next?.toMeasure === prev?.toMeasure) return;
    this.reconfigure(() => (this.requestedLoop = next));
  }

  setSpeed(speed: number): void {
    if (this.disposed || !Number.isFinite(speed)) return;
    const next = clamp(speed, MIN_SPEED, MAX_SPEED);
    if (next === this.speed) return;
    if (this.timer !== null) {
      // Everything before the horizon is already scheduled at the old speed, so
      // the tempo changes from there on: position stays continuous and no
      // step can overtake one that was scheduled earlier.
      const pivot = Math.max(this.clock(), this.horizon);
      this.anchorV = this.vAt(pivot);
      this.anchorClock = pivot;
    }
    this.speed = next;
    this.emit('state', this.state);
  }

  play(): void {
    if (this.disposed || this.playing || this.active.length === 0) return;
    // play() is normally called from a click/keypress, which is what browsers require to start audio.
    if (this.usesAudioClock) void resumeAudio().catch(() => {});
    const rewind = this.finished;
    if (rewind) {
      this.startNewRun();
      this.resumePos = null;
    }
    this.playing = true;
    this.playSince = this.clock();
    this.run();
    if (rewind) this.emitStep();
    this.emit('state', this.state);
  }

  pause(): void {
    if (this.disposed || !this.playing) return;
    this.stopPlaying();
    this.emit('state', this.state);
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Back to the start of the song/loop with fresh stats; keeps playing if it was. */
  restart(): void {
    if (this.disposed) return;
    this.halt();
    this.resumePos = null;
    this.resetStats();
    this.rewind();
    if (this.playing) this.run();
    this.announce();
  }

  /** Jumps to `index`, or the nearest later step that has something to play. */
  seekStep(index: number): void {
    if (this.disposed) return;
    this.halt();
    this.resumePos = null;
    this.finished = false;
    this.stepDirty = false;
    this.stepIndex = this.snap(index);
    if (this.playing) this.run();
    this.announce();
  }

  /**
   * Moves on without the current step having been played: the way out when a
   * note is not recognised. In wait mode the step lowers the accuracy and is
   * left out of the summary's played steps.
   */
  skipStep(): void {
    if (this.disposed || this.finished || this.active.length === 0) return;
    if (this.mode === 'wait') {
      this.skipped++;
      this.stepDirty = true;
      this.advance();
      return;
    }
    const next = lowerBound(this.active, this.stepIndex + 1);
    if (next < this.active.length) this.seekStep(this.active[next]);
  }

  /** Back to the previous step that has something to play; the run's stats stay as they are. */
  stepBack(): void {
    if (this.disposed || this.active.length === 0) return;
    // A finished run rests on its last step, which is then the one to play again.
    const previous = this.finished ? this.active.length - 1 : lowerBound(this.active, this.stepIndex) - 1;
    if (previous >= 0) this.seekStep(this.active[previous]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.halt();
    this.playing = false;
    this.disposed = true;
    for (const off of this.unsubscribe) off();
  }

  /* ───────────────────────── Range / run bookkeeping ───────────────────────── */

  private expectedOf(step: Step): NoteEvent[] {
    const hand = HAND_OF[this.hands];
    return hand ? step.notes.filter((note) => note.hand === hand) : step.notes;
  }

  private normaliseLoop(loop: LoopRange | null | undefined): LoopRange | null {
    if (!loop || !Number.isFinite(loop.fromMeasure) || !Number.isFinite(loop.toMeasure)) return null;
    const { steps } = this.song;
    const lastMeasure = Math.max(1, this.song.measureCount, steps.length ? steps[steps.length - 1].measure : 1);
    const a = clamp(Math.round(loop.fromMeasure), 1, lastMeasure);
    const b = clamp(Math.round(loop.toMeasure), 1, lastMeasure);
    return { fromMeasure: Math.min(a, b), toMeasure: Math.max(a, b) };
  }

  /** Derives the active steps and the pass timing from hands + requested loop. */
  private recompute(): void {
    const { steps } = this.song;
    const hand = HAND_OF[this.hands];
    const playable = (step: Step) => !hand || step.notes.some((note) => note.hand === hand);

    let from = 0;
    let to = steps.length - 1;
    this.loop = null;
    const want = this.requestedLoop;
    if (want) {
      const inRange = (step: Step) => step.measure >= want.fromMeasure && step.measure <= want.toMeasure;
      // With unrolled repeats a measure range can occur several times; loop the
      // first occurrence that has something to play.
      for (let i = 0; i < steps.length && !this.loop; i++) {
        if (!inRange(steps[i])) continue;
        let end = i;
        let hasNotes = false;
        for (; end < steps.length && inRange(steps[end]); end++) hasNotes ||= playable(steps[end]);
        if (hasNotes) {
          from = i;
          to = end - 1;
          this.loop = { ...want };
        }
        i = end;
      }
    }

    this.active = [];
    let lastNoteEnd = 0;
    for (let i = from; i <= to; i++) {
      if (!playable(steps[i])) continue;
      this.active.push(i);
      for (const note of this.expectedOf(steps[i])) lastNoteEnd = Math.max(lastNoteEnd, note.start + note.duration);
    }

    let rangeEnd = lastNoteEnd;
    this.rangeStart = 0;
    if (this.loop) {
      // The first onset of any hand is the best available estimate of a bar line,
      // which keeps rests of the practised hand inside the loop and its length musical.
      this.rangeStart = steps[from].time;
      rangeEnd = to + 1 < steps.length ? steps[to + 1].time : Math.max(this.song.duration, lastNoteEnd);
    }
    const lastOnset = this.active.length ? steps[this.active[this.active.length - 1]].time : this.rangeStart;
    this.passLength = Math.max(rangeEnd, lastOnset + MIN_NOTE_SECONDS) - this.rangeStart;
  }

  /** First active step at or after `index`; past the end → loop start, or the last step without a loop. */
  private snap(index: number): number {
    const { active } = this;
    const wanted = Number.isFinite(index) ? Math.round(index) : 0;
    if (active.length === 0) return clamp(wanted, 0, Math.max(0, this.song.steps.length - 1));
    const i = lowerBound(active, wanted);
    if (i < active.length) return active[i];
    return this.loop ? active[0] : active[active.length - 1];
  }

  private elapsedNow(): number {
    return this.elapsedBase + (this.playing ? Math.max(0, this.clock() - this.playSince) : 0);
  }

  private resetStats(): void {
    this.completed = 0;
    this.clean = 0;
    this.wrong = 0;
    this.skipped = 0;
    this.stepDirty = false;
    this.keyCompleted = false;
    this.elapsedBase = 0;
    this.playSince = this.clock();
  }

  private rewind(): void {
    this.finished = false;
    this.stepIndex = this.snap(0);
  }

  /** Fresh stats; a finished run also goes back to the first step. */
  private startNewRun(): void {
    this.resetStats();
    if (this.finished) this.rewind();
  }

  private summarise(completed: boolean): RunSummary {
    const scored = this.mode === 'wait' && this.keyCompleted && this.completed > 0;
    const played = this.completed - this.skipped;
    return {
      songId: this.song.id,
      mode: this.mode,
      hands: this.hands,
      loop: this.loop && { ...this.loop },
      steps: played,
      accuracy: scored ? this.clean / this.completed : null,
      seconds: this.elapsedNow(),
      // Skipping to the end is not playing the song.
      completed: completed && played > 0,
    };
  }

  /** Hands or loop changed: a new run over a new set of steps, staying where the player is. */
  private reconfigure(change: () => void): void {
    this.halt();
    change();
    this.recompute();
    this.startNewRun();
    this.stepIndex = this.snap(this.stepIndex);
    if (this.playing) {
      if (this.active.length > 0) this.run();
      else this.playing = false;
    }
    this.announce();
  }

  private stopPlaying(): void {
    if (!this.playing) return;
    this.elapsedBase = this.elapsedNow();
    this.playing = false;
    this.halt();
  }

  /** Stops arming/scheduling without touching the `playing` flag. */
  private halt(): void {
    this.disarm();
    this.stopTransport(true);
  }

  private run(): void {
    if (this.mode === 'wait') this.armSources();
    else this.startTransport();
  }

  private emitStep(): void {
    const step = this.currentStep;
    if (step) this.emit('step', { step, expected: this.expectedOf(step) });
  }

  private announce(): void {
    this.emitStep();
    this.emit('state', this.state);
  }

  /* ───────────────────────── Wait mode ───────────────────────── */

  private armedNotes(): number[] {
    return [...new Set(this.expected.map((note) => note.midi))];
  }

  /** Starts the current step's matching round again (after the matching rules changed). */
  rearm(): void {
    if (this.awaiting) this.arm(this.sources, this.armedNotes());
  }

  private armSources(): void {
    this.armed = true;
    this.awaiting = true;
    this.arm(this.sources, this.armedNotes());
  }

  private disarm(): void {
    if (!this.armed) return;
    this.armed = false;
    this.awaiting = false;
    this.arm(this.sources, null);
  }

  private arm(sources: NoteSource[], notes: number[] | null): void {
    this.arming = true;
    try {
      for (const source of sources) source.arm(notes);
    } finally {
      this.arming = false;
    }
  }

  private onComplete(source: NoteSource): void {
    // Exactly one advance per arm: a second source finishing the same step, a
    // completion that arrives after pause/seek/mode change, or one emitted from
    // inside arm() itself must not move the session again.
    if (!this.awaiting || this.arming) return;
    if (source.id === 'mic') {
      // The sound of a key press reaches the mic after the key source has
      // already advanced; with a repeated note that echo would complete the
      // next step too. Give the mic a fresh round instead of dropping it.
      if (performance.now() < this.echoUntil) return this.arm([source], this.armedNotes());
    } else {
      this.keyCompleted = true;
      this.echoUntil = performance.now() + ECHO_MS;
    }
    this.advance();
  }

  /** Wait mode: books the current step and moves to the next one, or ends the pass after the last. */
  private advance(): void {
    this.awaiting = false;

    this.completed++;
    if (!this.stepDirty) this.clean++;
    this.stepDirty = false;

    const next = lowerBound(this.active, this.stepIndex + 1);
    let summary: RunSummary | null = null;
    if (next < this.active.length) {
      this.stepIndex = this.active[next];
    } else {
      summary = this.summarise(true);
      if (this.loop) {
        this.resetStats();
        this.stepIndex = this.active[0];
      } else {
        this.finishRun();
      }
    }
    // A step skipped while paused stays paused.
    if (this.playing) this.armSources();
    if (summary) this.emit('finished', summary);
    this.announce();
  }

  private onWrong(source: NoteSource, midi: number): void {
    if (!this.awaiting) return;
    // Playing along with the other hand while practising one is not a mistake.
    if (this.currentStep?.notes.some((note) => note.midi === midi)) return;
    this.wrong++;
    this.stepDirty = true;
    this.emit('wrong', { midi, source: source.id });
    this.emit('state', this.state);
  }

  /** A source that comes online mid-step (mic switched on, keyboard plugged in) has missed the arm call. */
  private onStatus(source: NoteSource, active: boolean): void {
    const was = this.sourceActive.get(source);
    this.sourceActive.set(source, active);
    if (active && !was && this.awaiting && !this.arming) this.arm([source], this.armedNotes());
  }

  /** End of the song without a loop (both modes): stop and wait for play()/restart(). */
  private finishRun(): void {
    this.elapsedBase = this.elapsedNow();
    this.playing = false;
    this.finished = true;
    this.resumePos = null;
    this.disarm();
    this.stopTransport(false);
  }

  /* ───────────────────────── Listen mode ───────────────────────── */

  private vAt(clockTime: number): number {
    return this.anchorV + (clockTime - this.anchorClock) * this.speed;
  }

  private clockAt(v: number): number {
    return this.anchorClock + (v - this.anchorV) / this.speed;
  }

  private startTransport(): void {
    const { steps } = this.song;
    const now = this.clock();
    const resume = this.resumePos === null ? -1 : this.resumePos - this.rangeStart;
    this.resumePos = null;

    let v: number;
    if (resume >= 0 && resume <= this.passLength) {
      v = resume;
      this.cursor = this.active.findIndex((index) => steps[index].time - this.rangeStart >= resume - 1e-6);
      if (this.cursor < 0) this.cursor = this.active.length;
    } else {
      this.cursor = lowerBound(this.active, this.stepIndex);
      v = steps[this.stepIndex].time - this.rangeStart;
    }
    this.passOffset = 0;
    this.anchorV = this.minV = v;
    this.anchorClock = now + LEAD_IN;
    this.horizon = now;
    this.endQueued = false;
    this.queue = [];
    this.timer = setInterval(this.pump, TICK_MS);
    this.pump();
  }

  /** `silence` cuts what is sounding/scheduled and remembers the position (pause, seek …); otherwise notes ring out. */
  private stopTransport(silence: boolean): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    clearTimeout(this.wakeTimer);
    this.timer = null;
    this.queue = [];
    if (silence) {
      const v = Math.max(this.vAt(this.clock()), this.minV);
      this.resumePos = this.rangeStart + (this.loop ? v % this.passLength : Math.min(v, this.passLength));
      this.piano.stopAll();
    }
    const still = [...this.sounding.values()];
    this.sounding.clear();
    for (const { note } of still) this.emit('sound', { midi: note.midi, hand: note.hand, on: false });
  }

  private readonly pump = (): void => {
    const run = this.timer;
    if (run === null) return;
    const now = this.clock();
    this.drain(now);
    if (this.timer !== run) return; // a listener paused/sought, or the run finished
    this.scheduleAhead(now);

    // The interval alone would deliver UI events up to a tick late.
    clearTimeout(this.wakeTimer);
    const next = this.queue[0];
    if (next && next.t - now < TICK_MS / 1000) {
      this.wakeTimer = setTimeout(this.pump, Math.max(1, (next.t - EARLY - now) * 1000));
    }
  };

  private drain(now: number): void {
    const queue = this.queue;
    while (queue.length > 0 && queue[0].t <= now + EARLY) {
      queue.shift()!.fire();
      if (this.queue !== queue) return; // transport stopped or restarted by a listener
    }
  }

  private enqueue(t: number, fire: () => void): void {
    const queue = this.queue;
    let i = queue.length;
    while (i > 0 && queue[i - 1].t > t) i--; // after equal times: keeps scheduling order
    queue.splice(i, 0, { t, fire });
  }

  private scheduleAhead(now: number): void {
    // If timers stalled (background tab, long main-thread task) the notes that
    // were due meanwhile would all fire at once; delay the music instead.
    const lag = now - this.horizon;
    if (lag > 0) this.anchorClock += lag;

    const { steps } = this.song;
    const horizon = now + LOOKAHEAD;
    while (!this.endQueued) {
      if (this.cursor < this.active.length) {
        const index = this.active[this.cursor];
        const at = this.clockAt(this.passOffset + steps[index].time - this.rangeStart);
        if (at > horizon) break;
        this.scheduleStep(index, at);
        this.cursor++;
        continue;
      }
      const passEnd = this.clockAt(this.passOffset + this.passLength);
      if (passEnd > horizon) break;
      if (this.loop) {
        this.enqueue(passEnd, () => {
          const summary = this.summarise(true);
          this.resetStats();
          this.emit('finished', summary);
          this.emit('state', this.state);
        });
        this.passOffset += this.passLength;
        this.cursor = 0;
      } else {
        this.endQueued = true;
        this.enqueue(passEnd, () => {
          const summary = this.summarise(true);
          this.finishRun();
          this.emit('finished', summary);
          this.emit('state', this.state);
        });
      }
    }
    this.horizon = horizon;
  }

  private scheduleStep(index: number, at: number): void {
    const notes = this.expectedOf(this.song.steps[index]);
    for (const note of notes) {
      const seconds = Math.max(MIN_NOTE_SECONDS, note.duration / this.speed);
      this.piano.play(note.midi, seconds, LISTEN_VELOCITY[note.hand], at);
      // Keys lift slightly early so a repeated note visibly re-strikes.
      this.enqueue(at + Math.max(seconds - 0.04, seconds * 0.8), () => this.setSounding(note, false));
    }
    this.enqueue(at, () => {
      this.stepIndex = index;
      this.completed++;
      this.clean++;
      for (const note of notes) this.setSounding(note, true);
      this.announce();
    });
  }

  /** Counts overlapping strikes of one key so an earlier note's end can't switch off a later one. */
  private setSounding(note: NoteEvent, on: boolean): void {
    const key = `${note.hand}${note.midi}`;
    const entry = this.sounding.get(key);
    if (on) {
      if (entry) {
        entry.count++;
        return;
      }
      this.sounding.set(key, { note, count: 1 });
    } else {
      if (!entry || --entry.count > 0) return;
      this.sounding.delete(key);
    }
    this.emit('sound', { midi: note.midi, hand: note.hand, on });
  }
}
