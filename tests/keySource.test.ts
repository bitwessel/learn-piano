import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeySource } from '../src/input/keySource';
import type { NoteSourceEvents } from '../src/types';

type Logged = [keyof NoteSourceEvents, unknown];

function record(source: KeySource, events: (keyof NoteSourceEvents)[] = ['hit', 'wrong', 'complete']): Logged[] {
  const log: Logged[] = [];
  for (const event of events) source.on(event, (payload) => log.push([event, payload]));
  return log;
}

describe('KeySource matching', () => {
  it('completes a single note with hit followed by complete', () => {
    const source = new KeySource('virtual');
    const log = record(source);
    source.arm([60]);
    source.noteOn(60);
    expect(log).toEqual([
      ['hit', { midi: 60 }],
      ['complete', {}],
    ]);
  });

  it('reports its id and is always active', () => {
    expect(new KeySource('midi').id).toBe('midi');
    expect(new KeySource('virtual').active).toBe(true);
  });

  it('emits raw noteon/noteoff whether armed or not, with a default velocity', () => {
    const source = new KeySource('virtual');
    const log = record(source, ['noteon', 'noteoff', 'wrong', 'hit']);
    source.noteOn(64);
    source.noteOn(65, 0.25);
    source.noteOff(64);
    expect(log).toEqual([
      ['noteon', { midi: 64, velocity: 0.8 }],
      ['noteon', { midi: 65, velocity: 0.25 }],
      ['noteoff', { midi: 64 }],
    ]);
    expect([...source.held]).toEqual([65]);
  });

  it('needs every note of a chord held down together', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60, 64, 67]);
    source.noteOn(60);
    source.noteOn(64);
    source.noteOff(60); // let go before the chord was complete
    source.noteOn(67);
    expect(log.filter(([e]) => e === 'complete')).toHaveLength(0);
    source.noteOn(60);
    expect(log.filter(([e]) => e === 'complete')).toHaveLength(1);
    expect(log.filter(([e]) => e === 'hit')).toHaveLength(4);
  });

  it('with octaves, counts a key an octave above or below for the expected note', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.octaves = true;
    source.arm([60]);
    source.noteOn(48);
    expect(log).toEqual([
      ['hit', { midi: 60 }],
      ['complete', {}],
    ]);
    source.noteOff(48);

    log.length = 0;
    source.arm([36, 64, 67]);
    source.noteOn(48); // bass an octave up
    source.noteOn(76); // middle note an octave up
    source.noteOn(67);
    expect(log).toEqual([
      ['hit', { midi: 36 }],
      ['hit', { midi: 64 }],
      ['hit', { midi: 67 }],
      ['complete', {}],
    ]);
  });

  it('with octaves, still rejects other keys and needs the octave key held for a chord', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.octaves = true;
    source.arm([60, 64]);
    source.noteOn(61);
    source.noteOn(84); // two octaves away
    source.noteOn(72);
    source.noteOff(72);
    source.noteOn(64);
    expect(log).toEqual([
      ['wrong', { midi: 61 }],
      ['wrong', { midi: 84 }],
      ['hit', { midi: 60 }],
      ['hit', { midi: 64 }],
    ]);
  });

  it('without octaves, a key an octave away is wrong', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60]);
    source.noteOn(72);
    expect(log).toEqual([['wrong', { midi: 72 }]]);
  });

  it('accepts a chord rolled in any order', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60, 64, 67]);
    source.noteOn(67);
    source.noteOn(60);
    source.noteOn(64);
    expect(log[log.length - 1]).toEqual(['complete', {}]);
  });

  it('does not count a note that was already held when armed until it is struck again', () => {
    const source = new KeySource('midi');
    source.noteOn(60);
    const log = record(source);
    source.arm([60]);
    expect(log).toEqual([]);
    source.noteOn(60); // duplicate note-on without a release: not a new attack
    expect(log).toEqual([]);
    source.noteOff(60);
    source.noteOn(60);
    expect(log).toEqual([
      ['hit', { midi: 60 }],
      ['complete', {}],
    ]);
  });

  it('requires a fresh attack for the same pitch in the next round', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60]);
    source.noteOn(60);
    source.arm([60]); // still held from the previous step
    expect(log.filter(([e]) => e === 'complete')).toHaveLength(1);
    source.noteOff(60);
    source.noteOn(60);
    expect(log.filter(([e]) => e === 'complete')).toHaveLength(2);
  });

  it('ignores duplicate note-ons (key auto-repeat)', () => {
    const source = new KeySource('virtual');
    const log = record(source, ['noteon', 'wrong']);
    source.arm([60]);
    source.noteOn(61);
    source.noteOn(61);
    source.noteOn(61);
    expect(log).toEqual([
      ['noteon', { midi: 61, velocity: 0.8 }],
      ['wrong', { midi: 61 }],
    ]);
  });

  it('emits wrong only while armed', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.noteOn(50);
    source.noteOff(50);
    source.arm([60]);
    source.noteOn(50);
    source.noteOff(50);
    source.arm(null);
    source.noteOn(50);
    source.noteOff(50);
    expect(log).toEqual([['wrong', { midi: 50 }]]);
  });

  it('a wrong note does not block completion', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60]);
    source.noteOn(61);
    source.noteOn(60);
    expect(log.map(([e]) => e)).toEqual(['wrong', 'hit', 'complete']);
  });

  it('completes nothing when armed with an empty list', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([]);
    source.noteOn(60);
    expect(log).toEqual([]);
  });

  it('completes once per arm and stays quiet afterwards', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60]);
    source.noteOn(60);
    source.noteOff(60);
    source.noteOn(60);
    source.noteOn(62);
    expect(log).toEqual([
      ['hit', { midi: 60 }],
      ['complete', {}],
    ]);
  });

  it('treats duplicate armed notes as one', () => {
    const source = new KeySource('midi');
    const log = record(source);
    source.arm([60, 60]);
    source.noteOn(60);
    expect(log[log.length - 1]).toEqual(['complete', {}]);
  });

  it('treats note-on with velocity 0 as note-off', () => {
    const source = new KeySource('midi');
    source.noteOn(60);
    source.noteOn(60, 0);
    expect(source.held.size).toBe(0);
  });

  it('does not complete a round that a listener replaced during the hit event', () => {
    const source = new KeySource('midi');
    const log = record(source);
    const off = source.on('hit', () => source.arm([72]));
    source.arm([60]);
    source.noteOn(60);
    off();
    expect(log.map(([e]) => e)).toEqual(['hit']);
    source.noteOn(72);
    expect(log.map(([e]) => e)).toEqual(['hit', 'hit', 'complete']);
  });

  it('does not count a strike for a round armed from its own noteon event', () => {
    const source = new KeySource('virtual');
    const log = record(source);
    const off = source.on('noteon', () => source.arm([60]));
    source.noteOn(60);
    off();
    expect(log).toEqual([]);
    source.noteOff(60);
    source.noteOn(60);
    expect(log.map(([e]) => e)).toEqual(['hit', 'complete']);
  });

  it('counts a strike for a round armed from onBeforeNoteOn, and does not call it for key repeats', () => {
    const source = new KeySource('virtual');
    const log = record(source);
    let calls = 0;
    source.onBeforeNoteOn = () => {
      calls++;
      source.arm([60]);
    };
    source.noteOn(60);
    source.noteOn(60);
    expect(calls).toBe(1);
    expect(log.map(([e]) => e)).toEqual(['hit', 'complete']);
  });

  it('releaseAll lifts every held key', () => {
    const source = new KeySource('midi');
    source.noteOn(60);
    source.noteOn(64);
    const log = record(source, ['noteoff']);
    source.releaseAll();
    expect(log).toEqual([
      ['noteoff', { midi: 60 }],
      ['noteoff', { midi: 64 }],
    ]);
    expect(source.held.size).toBe(0);
  });
});

/* ───────────────────────── MidiInput (fake Web MIDI) ───────────────────────── */

class FakePort {
  state: 'connected' | 'disconnected' = 'connected';
  onmidimessage: ((event: { data: Uint8Array | null }) => void) | null = null;
  constructor(
    readonly id: string,
    readonly name: string,
  ) {}
  send(...bytes: number[]): void {
    this.onmidimessage?.({ data: new Uint8Array(bytes) });
  }
}

class FakeAccess {
  inputs = new Map<string, FakePort>();
  onstatechange: (() => void) | null = null;
  plug(port: FakePort): void {
    port.state = 'connected';
    this.inputs.set(port.id, port);
    this.onstatechange?.();
  }
  unplug(port: FakePort): void {
    port.state = 'disconnected';
    this.onstatechange?.();
  }
}

async function loadMidiInput(requestMIDIAccess?: (options?: { sysex?: boolean }) => Promise<unknown>) {
  vi.resetModules();
  vi.stubGlobal('navigator', requestMIDIAccess ? { requestMIDIAccess } : {});
  return (await import('../src/input/midiInput')).MidiInput;
}

describe('MidiInput', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports unsupported browsers and rejects start() with a readable message', async () => {
    const MidiInput = await loadMidiInput();
    expect(MidiInput.supported).toBe(false);
    const midi = new MidiInput();
    const statuses: NoteSourceEvents['status'][] = [];
    midi.on('status', (s) => statuses.push(s));
    await expect(midi.start()).rejects.toThrow(/does not support MIDI/);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].active).toBe(false);
    expect(statuses[0].error).toMatch(/does not support MIDI/);
  });

  it('rejects with a human-readable error when permission is denied', async () => {
    const denied = Object.assign(new Error('raw browser text'), { name: 'NotAllowedError' });
    const MidiInput = await loadMidiInput(() => Promise.reject(denied));
    const midi = new MidiInput();
    const statuses: NoteSourceEvents['status'][] = [];
    midi.on('status', (s) => statuses.push(s));
    await expect(midi.start()).rejects.toThrow(/MIDI access was blocked/);
    expect(statuses[0].error).toMatch(/blocked/);
    expect(midi.active).toBe(false);
    // A later attempt asks again instead of returning the cached failure.
    await expect(midi.start()).rejects.toThrow(/blocked/);
  });

  it('requests access without sysex, listens on all inputs and parses note messages on any channel', async () => {
    const access = new FakeAccess();
    const a = new FakePort('a', 'Keystation 61');
    const b = new FakePort('b', 'Digital Piano');
    access.inputs.set('a', a).set('b', b);
    const request = vi.fn(() => Promise.resolve(access));
    const MidiInput = await loadMidiInput(request);
    expect(MidiInput.supported).toBe(true);

    const midi = new MidiInput();
    const log: Logged[] = [];
    for (const event of ['noteon', 'noteoff', 'status'] as const) midi.on(event, (p) => log.push([event, p]));
    expect(midi.active).toBe(false);
    await Promise.all([midi.start(), midi.start()]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({ sysex: false });
    expect(midi.active).toBe(true);
    expect(midi.deviceNames).toEqual(['Keystation 61', 'Digital Piano']);
    expect(log).toEqual([['status', { active: true, label: 'Keystation 61, Digital Piano' }]]);
    log.length = 0;

    a.send(0x90, 60, 127); // note-on, channel 1
    b.send(0x95, 64, 64); // note-on, channel 6
    a.send(0x80, 60, 0); // note-off
    b.send(0x95, 64, 0); // note-on with velocity 0 = note-off
    a.send(0xb0, 64, 127); // sustain pedal: ignored
    a.send(0xf8); // timing clock: ignored
    expect(log).toEqual([
      ['noteon', { midi: 60, velocity: 1 }],
      ['noteon', { midi: 64, velocity: 64 / 127 }],
      ['noteoff', { midi: 60 }],
      ['noteoff', { midi: 64 }],
    ]);
  });

  it('matches armed notes like any key source', async () => {
    const access = new FakeAccess();
    const port = new FakePort('a', 'Keys');
    access.inputs.set('a', port);
    const MidiInput = await loadMidiInput(() => Promise.resolve(access));
    const midi = new MidiInput();
    await midi.start();
    const complete = vi.fn();
    midi.on('complete', complete);
    midi.arm([60, 64]);
    port.send(0x90, 60, 90);
    port.send(0x90, 64, 90);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('handles hot-plugging and releases keys held on a device that disappears', async () => {
    const access = new FakeAccess();
    const MidiInput = await loadMidiInput(() => Promise.resolve(access));
    const midi = new MidiInput();
    const log: Logged[] = [];
    for (const event of ['noteon', 'noteoff', 'status'] as const) midi.on(event, (p) => log.push([event, p]));
    await midi.start();
    expect(log).toEqual([['status', { active: false, label: 'No MIDI keyboard connected' }]]);
    log.length = 0;

    const port = new FakePort('x', 'Stage Piano');
    access.plug(port);
    expect(midi.active).toBe(true);
    expect(log).toEqual([['status', { active: true, label: 'Stage Piano' }]]);
    access.onstatechange?.(); // unrelated state change: no duplicate status
    expect(log).toHaveLength(1);
    log.length = 0;

    port.send(0x90, 48, 100);
    access.unplug(port);
    expect(log.map(([e]) => e)).toEqual(['noteon', 'noteoff', 'status']);
    expect(log[2][1]).toEqual({ active: false, label: 'No MIDI keyboard connected' });
    expect(midi.held.size).toBe(0);
    expect(port.onmidimessage).toBeNull();

    access.plug(port);
    port.send(0x90, 50, 100);
    expect(midi.held.has(50)).toBe(true);
  });

  it('stop() detaches from all ports and start() can reconnect', async () => {
    const access = new FakeAccess();
    const port = new FakePort('a', 'Keys');
    access.inputs.set('a', port);
    const MidiInput = await loadMidiInput(() => Promise.resolve(access));
    const midi = new MidiInput();
    await midi.start();
    midi.stop();
    expect(midi.active).toBe(false);
    expect(midi.deviceNames).toEqual([]);
    expect(port.onmidimessage).toBeNull();
    expect(access.onstatechange).toBeNull();
    await midi.start();
    expect(midi.active).toBe(true);
  });

  it('ignores a permission prompt that is answered after stop()', async () => {
    const access = new FakeAccess();
    access.inputs.set('a', new FakePort('a', 'Keys'));
    let grant!: (value: FakeAccess) => void;
    const MidiInput = await loadMidiInput(() => new Promise((resolve) => (grant = resolve)));
    const midi = new MidiInput();
    const started = midi.start();
    midi.stop();
    grant(access);
    await started;
    expect(midi.active).toBe(false);
    expect(access.onstatechange).toBeNull();
  });
});
