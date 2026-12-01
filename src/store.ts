import type { RunSummary, Settings, SongProgress } from './types';

const KEY = 'learn-piano:v1';

interface Data {
  settings: Settings;
  progress: Record<string, SongProgress>;
}

const DEFAULT_SETTINGS: Settings = {
  hands: 'both',
  mode: 'wait',
  speed: 1,
  view: 'sheet',
  sheetLayout: 'horizontal',
  micEnabled: false,
  midiSound: true,
  showNoteNames: true,
  octaveTolerance: true,
  micSensitivity: 'normal',
};

const EMPTY_PROGRESS: SongProgress = {
  sessions: 0,
  completions: 0,
  totalSeconds: 0,
  lastPracticed: null,
  bestAccuracy: null,
  furthest: 0,
  lastStep: 0,
};

/** In-memory copy, used when localStorage is unavailable or stops accepting writes (private mode, quota). */
let memory: Data | null = null;
let storageFailed = false;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
  options.includes(value as T) ? (value as T) : fallback;

const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);

/** A finite number within [min, max], else the fallback. */
function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

const count = (value: unknown): number => Math.floor(num(value, 0, 0, Number.MAX_SAFE_INTEGER));

/** Overlays the valid fields of `raw` on `base`; anything malformed keeps the base value. */
function mergeSettings(base: Settings, raw: unknown): Settings {
  if (!isRecord(raw)) return { ...base };
  return {
    hands: oneOf(raw.hands, ['left', 'right', 'both'], base.hands),
    mode: oneOf(raw.mode, ['wait', 'listen'], base.mode),
    speed: num(raw.speed, base.speed, 0.1, 4),
    view: oneOf(raw.view, ['sheet', 'roll'], base.view),
    sheetLayout: oneOf(raw.sheetLayout, ['horizontal', 'wrapped'], base.sheetLayout),
    micEnabled: bool(raw.micEnabled, base.micEnabled),
    midiSound: bool(raw.midiSound, base.midiSound),
    showNoteNames: bool(raw.showNoteNames, base.showNoteNames),
    octaveTolerance: bool(raw.octaveTolerance, base.octaveTolerance),
    micSensitivity: oneOf(raw.micSensitivity, ['normal', 'high', 'very-high'], base.micSensitivity),
  };
}

function cleanProgress(raw: unknown): SongProgress {
  if (!isRecord(raw)) return { ...EMPTY_PROGRESS };
  const accuracy = raw.bestAccuracy;
  const last = raw.lastPracticed;
  return {
    sessions: count(raw.sessions),
    completions: count(raw.completions),
    totalSeconds: num(raw.totalSeconds, 0, 0, Number.MAX_SAFE_INTEGER),
    lastPracticed: typeof last === 'string' && !Number.isNaN(Date.parse(last)) ? last : null,
    bestAccuracy: typeof accuracy === 'number' && Number.isFinite(accuracy) ? num(accuracy, 0, 0, 1) : null,
    furthest: num(raw.furthest, 0, 0, 1),
    lastStep: count(raw.lastStep),
  };
}

function parse(text: string | null): Data {
  let raw: unknown = null;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    // Corrupt JSON: start over with defaults.
  }
  const root = isRecord(raw) ? raw : {};
  // Null prototype: song ids are arbitrary strings and must not collide with Object.prototype keys.
  const progress: Record<string, SongProgress> = Object.create(null);
  if (isRecord(root.progress)) {
    for (const [songId, value] of Object.entries(root.progress)) progress[songId] = cleanProgress(value);
  }
  return { settings: mergeSettings(DEFAULT_SETTINGS, root.settings), progress };
}

function read(): Data {
  if (!storageFailed) {
    try {
      return parse(globalThis.localStorage.getItem(KEY));
    } catch {
      storageFailed = true;
    }
  }
  return (memory ??= parse(null));
}

function write(data: Data): void {
  if (!storageFailed) {
    try {
      globalThis.localStorage.setItem(KEY, JSON.stringify(data));
      return;
    } catch {
      storageFailed = true;
    }
  }
  memory = data;
}

function updateProgress(songId: string, change: (progress: SongProgress) => void): SongProgress {
  const data = read();
  const progress = data.progress[songId] ?? { ...EMPTY_PROGRESS };
  change(progress);
  data.progress[songId] = progress;
  write(data);
  return { ...progress };
}

export function loadSettings(): Settings {
  return { ...read().settings };
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const data = read();
  data.settings = mergeSettings(data.settings, patch);
  write(data);
  return { ...data.settings };
}

export function getProgress(songId: string): SongProgress {
  return { ...(read().progress[songId] ?? EMPTY_PROGRESS) };
}

export function getAllProgress(): Record<string, SongProgress> {
  return Object.fromEntries(Object.entries(read().progress).map(([songId, progress]) => [songId, { ...progress }]));
}

/**
 * Adds one run to a song's history. `info.furthest` is the fraction of the song
 * reached (0..1), `info.lastStep` where to offer "resume" next time.
 */
export function recordRun(summary: RunSummary, info: { furthest: number; lastStep: number }): SongProgress {
  return updateProgress(summary.songId, (progress) => {
    progress.furthest = Math.max(progress.furthest, num(info.furthest, 0, 0, 1));
    progress.lastStep = count(info.lastStep);
    // Opening a song and leaving without playing anything is not a practice session.
    if (summary.steps <= 0) return;

    progress.sessions += 1;
    progress.totalSeconds += num(summary.seconds, 0, 0, Number.MAX_SAFE_INTEGER);
    progress.lastPracticed = new Date().toISOString();
    // Only playing the whole song yourself counts as a completion and for the
    // best score: a perfect two-bar loop or a listen-through says little.
    if (summary.mode !== 'wait' || !summary.completed || summary.loop) return;
    progress.completions += 1;
    if (summary.accuracy !== null && Number.isFinite(summary.accuracy)) {
      progress.bestAccuracy = Math.max(progress.bestAccuracy ?? 0, num(summary.accuracy, 0, 0, 1));
    }
  });
}

export function saveLastStep(songId: string, step: number): void {
  updateProgress(songId, (progress) => {
    progress.lastStep = count(step);
  });
}

/** Forgets one song's progress, or all progress when no id is given. Settings are kept. */
export function clearProgress(songId?: string): void {
  const data = read();
  if (songId === undefined) data.progress = Object.create(null);
  else delete data.progress[songId];
  write(data);
}
