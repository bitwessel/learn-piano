import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunSummary, Settings } from '../src/types';

const KEY = 'learn-piano:v1';

const DEFAULTS: Settings = {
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

class FakeStorage {
  data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }
}

/** A fresh copy of the module, so its in-memory fallback state doesn't leak between tests. */
async function loadStore(storage?: unknown) {
  vi.resetModules();
  if (storage === undefined) vi.stubGlobal('localStorage', undefined);
  else vi.stubGlobal('localStorage', storage);
  return import('../src/store');
}

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    songId: 'ode',
    mode: 'wait',
    hands: 'both',
    loop: null,
    steps: 40,
    accuracy: 0.8,
    seconds: 90,
    completed: true,
    ...overrides,
  };
}

describe('store settings', () => {
  let storage: FakeStorage;
  beforeEach(() => {
    storage = new FakeStorage();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('returns the defaults when nothing is stored', async () => {
    const store = await loadStore(storage);
    expect(store.loadSettings()).toEqual(DEFAULTS);
    expect(storage.data.size).toBe(0);
  });

  it('persists a patch and returns the merged settings', async () => {
    const store = await loadStore(storage);
    expect(store.saveSettings({ hands: 'left', speed: 0.5 })).toEqual({ ...DEFAULTS, hands: 'left', speed: 0.5 });
    store.saveSettings({ micEnabled: true });
    expect(JSON.parse(storage.data.get(KEY)!).settings).toEqual({
      ...DEFAULTS,
      hands: 'left',
      speed: 0.5,
      micEnabled: true,
    });
    // survives a "page reload"
    const reloaded = await loadStore(storage);
    expect(reloaded.loadSettings()).toEqual({ ...DEFAULTS, hands: 'left', speed: 0.5, micEnabled: true });
  });

  it('falls back to defaults on corrupt JSON', async () => {
    storage.data.set(KEY, '{"settings": {"hands": "le');
    const store = await loadStore(storage);
    expect(store.loadSettings()).toEqual(DEFAULTS);
    expect(store.getProgress('ode').sessions).toBe(0);
    expect(store.saveSettings({ view: 'roll' }).view).toBe('roll');
  });

  it.each(['null', '42', '"text"', '[]', '{"settings": 5, "progress": []}'])('tolerates stored %s', async (text) => {
    storage.data.set(KEY, text);
    const store = await loadStore(storage);
    expect(store.loadSettings()).toEqual(DEFAULTS);
    expect(store.getAllProgress()).toEqual({});
  });

  it('repairs individual invalid fields and keeps the valid ones', async () => {
    storage.data.set(
      KEY,
      JSON.stringify({
        settings: { hands: 'feet', mode: 'listen', speed: 'fast', view: 'roll', micEnabled: 'yes', extra: 1 },
      }),
    );
    const store = await loadStore(storage);
    expect(store.loadSettings()).toEqual({ ...DEFAULTS, mode: 'listen', view: 'roll' });
  });

  it('ignores invalid values in a patch and clamps the speed', async () => {
    const store = await loadStore(storage);
    const bad = { hands: 'up', speed: Number.NaN, showNoteNames: 0 } as unknown as Partial<Settings>;
    expect(store.saveSettings(bad)).toEqual(DEFAULTS);
    expect(store.saveSettings({ speed: 99 }).speed).toBe(4);
  });

  it('returns copies that callers can mutate freely', async () => {
    const store = await loadStore(storage);
    store.loadSettings().hands = 'left';
    expect(store.loadSettings().hands).toBe('both');
  });
});

describe('store without usable storage', () => {
  afterEach(() => vi.unstubAllGlobals());

  const broken = {
    'missing localStorage': undefined,
    'getItem throws (blocked storage)': {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('SecurityError');
      },
    },
    'setItem throws (quota / private mode)': {
      getItem: () => null,
      setItem() {
        throw new Error('QuotaExceededError');
      },
    },
  };

  it.each(Object.entries(broken))('%s: never throws and keeps working in memory', async (_name, storage) => {
    const store = await loadStore(storage);
    expect(store.loadSettings()).toEqual(DEFAULTS);
    expect(store.saveSettings({ hands: 'right' }).hands).toBe('right');
    expect(store.loadSettings().hands).toBe('right');

    store.recordRun(run(), { furthest: 1, lastStep: 0 });
    store.saveLastStep('ode', 7);
    expect(store.getProgress('ode')).toMatchObject({ sessions: 1, completions: 1, lastStep: 7 });
    expect(Object.keys(store.getAllProgress())).toEqual(['ode']);
    store.clearProgress();
    expect(store.getAllProgress()).toEqual({});
    expect(store.loadSettings().hands).toBe('right');
  });

  it('in-memory copies are isolated from callers', async () => {
    const store = await loadStore(undefined);
    store.recordRun(run(), { furthest: 0.5, lastStep: 3 });
    store.getProgress('ode').sessions = 99;
    store.getAllProgress().ode.sessions = 99;
    store.loadSettings().speed = 3;
    expect(store.getProgress('ode').sessions).toBe(1);
    expect(store.loadSettings().speed).toBe(1);
  });
});

describe('store progress', () => {
  let storage: FakeStorage;
  beforeEach(() => {
    storage = new FakeStorage();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns empty progress for an unknown song', async () => {
    const store = await loadStore(storage);
    expect(store.getProgress('nope')).toEqual({
      sessions: 0,
      completions: 0,
      totalSeconds: 0,
      lastPracticed: null,
      bestAccuracy: null,
      furthest: 0,
      lastStep: 0,
    });
    expect(store.getAllProgress()).toEqual({});
  });

  it('records a completed run', async () => {
    const store = await loadStore(storage);
    const progress = store.recordRun(run(), { furthest: 1, lastStep: 0 });
    expect(progress).toEqual({
      sessions: 1,
      completions: 1,
      totalSeconds: 90,
      lastPracticed: '2026-03-01T10:00:00.000Z',
      bestAccuracy: 0.8,
      furthest: 1,
      lastStep: 0,
    });
    expect(store.getProgress('ode')).toEqual(progress);
  });

  it('accumulates runs and keeps the best accuracy and furthest point', async () => {
    const store = await loadStore(storage);
    store.recordRun(run({ accuracy: 0.9 }), { furthest: 1, lastStep: 0 });
    store.recordRun(run({ completed: false, steps: 10, accuracy: 1, seconds: 30 }), { furthest: 0.25, lastStep: 10 });
    const progress = store.recordRun(run({ accuracy: 0.7, seconds: 60 }), { furthest: 1, lastStep: 0 });
    expect(progress).toMatchObject({
      sessions: 3,
      completions: 2,
      totalSeconds: 180,
      bestAccuracy: 0.9,
      furthest: 1,
      lastStep: 0,
    });
  });

  it('does not count loops, listening or mic-only runs towards completions and best accuracy', async () => {
    const store = await loadStore(storage);
    store.recordRun(run({ loop: { fromMeasure: 1, toMeasure: 2 }, accuracy: 1 }), { furthest: 0.2, lastStep: 4 });
    store.recordRun(run({ mode: 'listen', accuracy: null }), { furthest: 1, lastStep: 0 });
    expect(store.getProgress('ode')).toMatchObject({ sessions: 2, completions: 0, bestAccuracy: null });
    store.recordRun(run({ accuracy: null }), { furthest: 1, lastStep: 0 });
    expect(store.getProgress('ode')).toMatchObject({ sessions: 3, completions: 1, bestAccuracy: null });
  });

  it('an empty run only updates the resume position', async () => {
    const store = await loadStore(storage);
    const progress = store.recordRun(run({ steps: 0, seconds: 4, completed: false, accuracy: null }), {
      furthest: 0.1,
      lastStep: 3,
    });
    expect(progress).toMatchObject({ sessions: 0, totalSeconds: 0, lastPracticed: null, furthest: 0.1, lastStep: 3 });
  });

  it('sanitises bad run data', async () => {
    const store = await loadStore(storage);
    const progress = store.recordRun(run({ seconds: Number.NaN, accuracy: 7 }), { furthest: 12, lastStep: -4.5 });
    expect(progress).toMatchObject({ totalSeconds: 0, bestAccuracy: 1, furthest: 1, lastStep: 0 });
  });

  it('keeps songs separate and clears one or all', async () => {
    const store = await loadStore(storage);
    store.recordRun(run({ songId: 'a' }), { furthest: 1, lastStep: 0 });
    store.recordRun(run({ songId: 'b' }), { furthest: 1, lastStep: 0 });
    store.saveSettings({ view: 'roll' });
    store.clearProgress('a');
    expect(Object.keys(store.getAllProgress())).toEqual(['b']);
    store.clearProgress();
    expect(store.getAllProgress()).toEqual({});
    expect(store.loadSettings().view).toBe('roll');
  });

  it('saveLastStep stores the resume point without counting a session', async () => {
    const store = await loadStore(storage);
    store.saveLastStep('ode', 12);
    expect(store.getProgress('ode')).toMatchObject({ sessions: 0, lastStep: 12 });
    expect((await loadStore(storage)).getProgress('ode').lastStep).toBe(12);
  });

  it('repairs corrupt progress entries', async () => {
    storage.data.set(
      KEY,
      JSON.stringify({
        progress: {
          good: { sessions: 2, completions: 1, totalSeconds: 50, lastPracticed: '2026-01-01T00:00:00.000Z', bestAccuracy: 0.5, furthest: 0.4, lastStep: 9 },
          bad: { sessions: -3, completions: 'x', totalSeconds: null, lastPracticed: 'yesterday-ish', bestAccuracy: 4, furthest: 9, lastStep: 2.7 },
          worse: 'nonsense',
        },
      }),
    );
    const store = await loadStore(storage);
    expect(store.getProgress('good')).toEqual({
      sessions: 2,
      completions: 1,
      totalSeconds: 50,
      lastPracticed: '2026-01-01T00:00:00.000Z',
      bestAccuracy: 0.5,
      furthest: 0.4,
      lastStep: 9,
    });
    expect(store.getProgress('bad')).toEqual({
      sessions: 0,
      completions: 0,
      totalSeconds: 0,
      lastPracticed: null,
      bestAccuracy: 1,
      furthest: 1,
      lastStep: 2,
    });
    expect(store.getProgress('worse').sessions).toBe(0);
  });

  it('handles song ids that collide with Object.prototype', async () => {
    const store = await loadStore(storage);
    expect(store.getProgress('constructor').sessions).toBe(0);
    store.recordRun(run({ songId: '__proto__' }), { furthest: 1, lastStep: 0 });
    expect(store.getProgress('__proto__').sessions).toBe(1);
    expect(({} as Record<string, unknown>).sessions).toBeUndefined();
    expect((await loadStore(storage)).getProgress('__proto__').sessions).toBe(1);
  });
});
