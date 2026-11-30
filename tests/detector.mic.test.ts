/** MicInput wiring against a mocked browser: getUserMedia → analyser → detector → events. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteSourceEvents } from '../src/types';
import { renderStrikes } from './helpers/harness';
import { synthRenderer } from './helpers/suite';

const FS = 48000;

function fakeBrowser(audio: Float32Array) {
  const track = {
    label: 'Fake microphone',
    stop: vi.fn(),
    getSettings: () => ({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }) as MediaTrackSettings,
    addEventListener: vi.fn(),
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = {
    fftSize: 2048,
    smoothingTimeConstant: 0.8,
    connect: vi.fn(),
    getFloatTimeDomainData(out: Float32Array) {
      const end = Math.round(ctx.currentTime * FS);
      for (let i = 0; i < out.length; i++) out[i] = audio[end - out.length + i] ?? 0;
    },
  };
  const ctx = {
    sampleRate: FS,
    currentTime: 0,
    state: 'running',
    resume: vi.fn(async () => {}),
    createAnalyser: () => analyser,
    createMediaStreamSource: vi.fn(() => source),
    destination: {},
  };
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream);
  vi.stubGlobal('window', { AudioContext: function () { return ctx; }, isSecureContext: true });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  return { ctx, analyser, source, track, getUserMedia };
}

async function load() {
  vi.resetModules();
  return (await import('../src/audio/micInput')).MicInput;
}

function named(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

describe('MicInput', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('listens through an analyser, reports hits and releases the microphone on stop', async () => {
    const audio = renderStrikes([{ time: 0.5, midi: 60, hold: 0.5 }], FS, 1.5, synthRenderer(8));
    const { ctx, analyser, source, track, getUserMedia } = fakeBrowser(audio);
    const MicInput = await load();
    expect(MicInput.supported).toBe(true);
    const mic = new MicInput();
    const events: { [K in keyof NoteSourceEvents]?: NoteSourceEvents[K][] } = {};
    for (const name of ['hit', 'complete', 'level', 'heard', 'status'] as const) {
      mic.on(name, (p) => ((events[name] ??= []) as unknown[]).push(p));
    }

    mic.arm([60]); // armed before the microphone is on: remembered
    await mic.start();
    expect(mic.active).toBe(true);
    expect(getUserMedia.mock.calls[0][0]).toEqual({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    expect(events.status?.at(-1)).toMatchObject({ active: true, label: expect.stringContaining('Fake microphone') });
    expect(analyser.fftSize).toBeGreaterThanOrEqual(8192);
    expect(analyser.smoothingTimeConstant).toBe(0);

    for (let t = 0; t < 1.4; t += 0.02) {
      ctx.currentTime = t;
      vi.advanceTimersByTime(20);
    }
    expect(events.hit).toEqual([{ midi: 60 }]);
    expect(events.complete).toHaveLength(1);
    expect(events.heard?.some((h) => h.notes.includes(60))).toBe(true);
    const levels = events.level!.length;
    expect(levels).toBeGreaterThan(10);
    expect(levels).toBeLessThanOrEqual(22); // ~15 per second, not one per poll

    // The microphone signal must never be audible: nothing is connected beyond the analyser.
    expect(source.connect).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(analyser);
    expect(analyser.connect).not.toHaveBeenCalled();

    mic.stop();
    expect(mic.active).toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(source.disconnect).toHaveBeenCalled();
    expect(events.status?.at(-1)).toMatchObject({ active: false });
  });

  it('falls back to plain constraints when the browser rejects the detailed ones', async () => {
    const { getUserMedia } = fakeBrowser(new Float32Array(FS));
    const stream = await getUserMedia({});
    getUserMedia.mockReset();
    getUserMedia.mockRejectedValueOnce(named('OverconstrainedError')).mockResolvedValueOnce(stream);
    const mic = new (await load())();
    await mic.start();
    expect(getUserMedia.mock.calls[1][0]).toEqual({ audio: true });
    expect(mic.active).toBe(true);
    mic.stop();
  });

  it('explains why the microphone is unavailable', async () => {
    const cases: [Error, RegExp][] = [
      [named('NotAllowedError'), /denied/i],
      [named('NotFoundError'), /no microphone/i],
      [named('NotReadableError'), /in use/i],
    ];
    for (const [error, message] of cases) {
      const { getUserMedia } = fakeBrowser(new Float32Array(FS));
      getUserMedia.mockRejectedValue(error);
      const mic = new (await load())();
      const statuses: NoteSourceEvents['status'][] = [];
      mic.on('status', (s) => statuses.push(s));
      await expect(mic.start()).rejects.toThrow(message);
      expect(mic.active).toBe(false);
      expect(statuses.at(-1)).toMatchObject({ active: false, error: expect.stringMatching(message) });
    }

    fakeBrowser(new Float32Array(FS));
    vi.stubGlobal('window', { isSecureContext: false });
    vi.stubGlobal('navigator', {});
    const MicInput = await load();
    expect(MicInput.supported).toBe(false);
    await expect(new MicInput().start()).rejects.toThrow(/https/);
  });
});
