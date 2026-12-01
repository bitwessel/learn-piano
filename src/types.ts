/**
 * Shared contracts between modules. Every module codes against these types;
 * change them only together with all users.
 */

export type Hand = 'L' | 'R';
export type HandMode = 'left' | 'right' | 'both';
export type PracticeMode = 'wait' | 'listen';

/* ───────────────────────── Song model ───────────────────────── */

/** One note the player has to strike (tie continuations are merged into `duration`). */
export interface NoteEvent {
  midi: number; // 21 (A0) … 108 (C8); 60 = middle C
  hand: Hand;
  start: number; // seconds from song start at 100 % speed
  duration: number; // seconds at 100 % speed
  measure: number; // 1-based measure ordinal in the source (pickup bar = 1)
}

/** All notes that start at the same moment, across both hands. Steps are in play order (repeats unrolled). */
export interface Step {
  index: number; // position in Song.steps
  time: number; // seconds at 100 % speed
  measure: number;
  notes: NoteEvent[]; // never empty; no rests
  cursorIndex?: number; // sheet songs only: how many iterator advances from the start reach this step
}

export interface Song {
  id: string;
  title: string;
  composer?: string;
  bpm: number; // nominal quarter-note tempo at 100 % speed
  duration: number; // seconds at 100 % speed (end of last note)
  measureCount: number;
  steps: Step[];
  hasSheet: boolean; // false for MIDI imports → only the falling-notes view is available
  minMidi: number;
  maxMidi: number;
}

export type SongFormat = 'simple' | 'musicxml' | 'mxl' | 'midi';

/** Library entry. Built-in songs come from public/songs/index.json, imported ones from IndexedDB. */
export interface SongMeta {
  id: string;
  title: string;
  composer?: string;
  difficulty?: 1 | 2 | 3;
  format: SongFormat;
  /** Built-in songs: path relative to the site root (e.g. "songs/ode-to-joy.json"). Absent for imported songs. */
  file?: string;
  imported?: boolean;
}

/* ───────────────────────── Note input ───────────────────────── */

export type SourceId = 'mic' | 'midi' | 'virtual';

export interface NoteSourceEvents {
  /** One of the armed notes has been recognised (UI feedback). */
  hit: { midi: number };
  /** Every armed note has been recognised → the engine advances. Emitted once per arm(). */
  complete: {};
  /** A confidently wrong note (key-based sources only; the mic never emits this). */
  wrong: { midi: number };
  /** Raw key events (key-based sources only). velocity 0..1 */
  noteon: { midi: number; velocity: number };
  noteoff: { midi: number };
  /** Mic only: best guess of the notes currently sounding, for display. */
  heard: { notes: number[] };
  /** Mic only: input level 0..1 (RMS mapped for a meter), ~15×/s. */
  level: { level: number };
  /** Source became available/unavailable or its description changed (device names, errors). */
  status: { active: boolean; label: string; error?: string };
}

export interface NoteSource {
  readonly id: SourceId;
  readonly active: boolean;
  on<K extends keyof NoteSourceEvents>(event: K, fn: (p: NoteSourceEvents[K]) => void): () => void;
  /**
   * Tell the source which notes the player must strike next (unique MIDI numbers),
   * or null when nothing is expected. Each arm() starts a fresh matching round:
   * notes need a *new* attack even if the same pitch was part of the previous round.
   */
  arm(notes: number[] | null): void;
}

/* ───────────────────────── Audio ───────────────────────── */

export interface Piano {
  readonly ready: boolean;
  load(): Promise<void>;
  /** `when` is an AudioContext time; omit for "now". velocity 0..1 */
  noteOn(midi: number, velocity?: number, when?: number): void;
  noteOff(midi: number, when?: number): void;
  /** noteOn + scheduled noteOff. */
  play(midi: number, duration: number, velocity?: number, when?: number): void;
  stopAll(): void;
}

/* ───────────────────────── Practice engine ───────────────────────── */

export interface LoopRange {
  fromMeasure: number; // inclusive, 1-based
  toMeasure: number; // inclusive
}

export interface SessionState {
  mode: PracticeMode;
  hands: HandMode;
  speed: number; // 0.25 … 1.5 (listen mode playback rate)
  loop: LoopRange | null;
  playing: boolean; // listen: transport running · wait: session armed and listening
  stepIndex: number; // current step (the one the player must play / that sounds next)
  stepCount: number;
  /** Steps of the active range completed so far in this run, and how many of them without a wrong note. */
  completedSteps: number;
  cleanSteps: number;
  wrongNotes: number;
  elapsed: number; // seconds of active practice in this run
  finished: boolean;
}

export interface RunSummary {
  songId: string;
  mode: PracticeMode;
  hands: HandMode;
  loop: LoopRange | null;
  steps: number;
  /** 0..1, or null when the run was played via microphone only (wrong notes are not counted there). */
  accuracy: number | null;
  seconds: number;
  completed: boolean; // reached the end of the song/range
}

export interface SessionEvents {
  /** Fired on every state change (cheap; UI re-reads `session.state`). */
  state: SessionState;
  /** Current step changed. `expected` = notes of the step filtered by hand mode (what to highlight). */
  step: { step: Step; expected: NoteEvent[] };
  hit: { midi: number; source: SourceId };
  wrong: { midi: number; source: SourceId };
  /** Listen mode: a note starts/stops sounding (for keyboard animation). */
  sound: { midi: number; hand: Hand; on: boolean };
  finished: RunSummary;
}

/* ───────────────────────── Persistence ───────────────────────── */

export interface Settings {
  hands: HandMode;
  mode: PracticeMode;
  speed: number;
  view: 'sheet' | 'roll';
  sheetLayout: 'horizontal' | 'wrapped';
  micEnabled: boolean;
  midiSound: boolean; // play the built-in piano for MIDI-keyboard input
  showNoteNames: boolean;
  /** Count a key an octave above or below the written note as correct (keyboards with fewer keys). */
  octaveTolerance: boolean;
  /** How readily the microphone believes it heard a note. */
  micSensitivity: MicSensitivity;
}

export type MicSensitivity = 'normal' | 'high' | 'very-high';

export interface SongProgress {
  sessions: number;
  completions: number;
  totalSeconds: number;
  lastPracticed: string | null; // ISO date
  bestAccuracy: number | null; // 0..1
  /** Furthest fraction of the song reached in any run, 0..1. */
  furthest: number;
  /** Where the player stopped last time (step index), to offer "resume". */
  lastStep: number;
}
