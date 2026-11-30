import { Midi } from '@tonejs/midi';
import { describe, expect, it } from 'vitest';
import { midiToSong } from '../src/songs/midiSong';
import type { SongMeta } from '../src/types';

const META: SongMeta = { id: 'imported-test', title: 'Test MIDI', composer: 'Nobody', format: 'midi', imported: true };

function toBuffer(midi: Midi): ArrayBuffer {
  const bytes = midi.toArray();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** A MIDI file at the given tempo; note times and durations are in quarter-note beats. */
function build(bpm: number | null, tracks: Array<Array<[midi: number, beat: number, beats: number]>>): Midi {
  const midi = new Midi();
  if (bpm !== null) midi.header.setTempo(bpm);
  for (const notes of tracks) {
    const track = midi.addTrack();
    for (const [pitch, beat, beats] of notes) {
      track.addNote({ midi: pitch, ticks: Math.round(beat * midi.header.ppq), durationTicks: Math.round(beats * midi.header.ppq) });
    }
  }
  return midi;
}

describe('midiToSong', () => {
  it('converts two tracks to right and left hand steps with times from the tempo', () => {
    const midi = build(120, [
      [[72, 0, 1], [74, 1, 1], [76, 2, 2], [77, 4, 4]],
      [[48, 0, 4], [43, 4, 4]],
    ]);
    const song = midiToSong(toBuffer(midi), META);

    expect(song).toMatchObject({
      id: 'imported-test',
      title: 'Test MIDI',
      composer: 'Nobody',
      bpm: 120,
      hasSheet: false,
      measureCount: 2,
      minMidi: 43,
      maxMidi: 77,
    });
    expect(song.duration).toBeCloseTo(4, 5);
    expect(song.steps.map((step) => step.time)).toEqual([0, 0.5, 1, 2]);
    expect(song.steps.map((step) => step.index)).toEqual([0, 1, 2, 3]);
    expect(song.steps.map((step) => step.measure)).toEqual([1, 1, 1, 2]);
    expect(song.steps.map((step) => step.notes.map((note) => `${note.hand}${note.midi}`))).toEqual([
      ['L48', 'R72'],
      ['R74'],
      ['R76'],
      ['L43', 'R77'],
    ]);
    expect(song.steps[0].notes[0]).toEqual({ midi: 48, hand: 'L', start: 0, duration: 2, measure: 1 });
    expect(song.steps[2].notes[0].duration).toBeCloseTo(1, 5);
    expect(song.steps.every((step) => step.cursorIndex === undefined)).toBe(true);
  });

  it('keeps the track order as the hands, whatever the pitches', () => {
    const song = midiToSong(toBuffer(build(100, [[[40, 0, 1]], [[80, 0, 1]]])), META);
    expect(song.steps[0].notes.map((note) => `${note.hand}${note.midi}`)).toEqual(['R40', 'L80']);
  });

  it('assigns a third track by its average pitch and ignores tracks without notes and drums', () => {
    const midi = build(100, [[], [[72, 0, 1]], [[48, 0, 1]], [[36, 1, 1], [40, 2, 1]], [[84, 3, 1]]]);
    const drums = midi.addTrack();
    drums.channel = 9;
    drums.addNote({ midi: 38, ticks: 0, durationTicks: 100 });
    const song = midiToSong(toBuffer(midi), META);
    expect(song.steps.map((step) => step.notes.map((note) => `${note.hand}${note.midi}`))).toEqual([
      ['L48', 'R72'],
      ['L36'],
      ['L40'],
      ['R84'],
    ]);
  });

  it('splits a single track at middle C', () => {
    const song = midiToSong(toBuffer(build(90, [[[59, 0, 1], [60, 0, 1], [64, 1, 1], [36, 2, 1]]])), META);
    expect(song.steps.map((step) => step.notes.map((note) => `${note.hand}${note.midi}`))).toEqual([
      ['L59', 'R60'],
      ['R64'],
      ['L36'],
    ]);
    expect(song.bpm).toBe(90);
  });

  it('merges onsets within about 30 ms into one step and keeps later ones apart', () => {
    const midi = new Midi();
    midi.header.setTempo(120);
    const track = midi.addTrack();
    track.addNote({ midi: 60, time: 1, duration: 0.5 });
    track.addNote({ midi: 64, time: 1.012, duration: 0.5 });
    track.addNote({ midi: 67, time: 1.024, duration: 0.5 });
    track.addNote({ midi: 72, time: 1.06, duration: 0.5 });
    const song = midiToSong(toBuffer(midi), META);
    expect(song.steps.map((step) => step.notes.map((note) => note.midi))).toEqual([[60, 64, 67], [72]]);
    expect(song.steps[0].time).toBeCloseTo(1, 2);
    expect(song.steps[0].notes.every((note) => note.start === song.steps[0].time)).toBe(true);
    expect(song.steps[1].time).toBeGreaterThan(song.steps[0].time + 0.03);
  });

  it('removes a key that is doubled within one hand', () => {
    const song = midiToSong(toBuffer(build(120, [[[60, 0, 1], [60, 0, 2]], [[48, 0, 1]]])), META);
    expect(song.steps[0].notes).toEqual([
      { midi: 48, hand: 'L', start: 0, duration: 0.5, measure: 1 },
      { midi: 60, hand: 'R', start: 0, duration: 1, measure: 1 },
    ]);
  });

  it('numbers measures from the time signature, including changes', () => {
    const midi = build(120, [[[60, 0, 1], [62, 3, 1], [64, 6, 1], [65, 9, 1], [67, 12, 1], [69, 13.5, 1]]]);
    midi.header.timeSignatures.push({ ticks: 0, timeSignature: [3, 4] });
    midi.header.timeSignatures.push({ ticks: 9 * midi.header.ppq, timeSignature: [6, 8] });
    midi.header.update();
    const song = midiToSong(toBuffer(midi), META);
    // 3/4 bars start at beats 0, 3, 6; from beat 9 on a 6/8 bar lasts three quarter beats too.
    expect(song.steps.map((step) => step.measure)).toEqual([1, 2, 3, 4, 5, 5]);
    expect(song.measureCount).toBe(5);
  });

  it('follows tempo changes and reports the first tempo', () => {
    const midi = build(null, [[[60, 0, 1], [62, 1, 1], [64, 2, 1]]]);
    midi.header.tempos.push({ ticks: 0, bpm: 60 });
    midi.header.tempos.push({ ticks: midi.header.ppq, bpm: 120 });
    midi.header.update();
    const song = midiToSong(toBuffer(midi), META);
    expect(song.bpm).toBe(60);
    expect(song.steps.map((step) => Number(step.time.toFixed(4)))).toEqual([0, 1, 1.5]);
    expect(song.duration).toBeCloseTo(2, 4);
  });

  it('defaults to 120 bpm without a tempo event', () => {
    const song = midiToSong(toBuffer(build(null, [[[60, 0, 1], [62, 1, 1]]])), META);
    expect(song.bpm).toBe(120);
    expect(song.steps[1].time).toBeCloseTo(0.5, 5);
  });

  it('has monotonically increasing step times and never an empty step', () => {
    const notes: Array<[number, number, number]> = [];
    for (let i = 0; i < 200; i++) notes.push([48 + ((i * 7) % 36), i * 0.25, 0.25]);
    const song = midiToSong(toBuffer(build(140, [notes])), META);
    expect(song.steps.length).toBe(200);
    for (let i = 1; i < song.steps.length; i++) expect(song.steps[i].time).toBeGreaterThan(song.steps[i - 1].time);
    expect(song.steps.every((step) => step.notes.length > 0)).toBe(true);
  });

  it('rejects files that are not MIDI or have no notes', () => {
    expect(() => midiToSong(new TextEncoder().encode('hello world').buffer as ArrayBuffer, META)).toThrow(
      /not a readable MIDI file/,
    );
    expect(() => midiToSong(toBuffer(build(120, [[]])), META)).toThrow('"Test MIDI" contains no notes to play.');
  });
});
