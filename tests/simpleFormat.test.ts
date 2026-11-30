// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSimpleSong, simpleToMusicXml, type SimpleSong } from '../src/songs/simpleFormat';
import type { SongMeta } from '../src/types';

const SONG_DIR = join(__dirname, '..', 'public', 'songs');
const DIVISIONS = 32; // per quarter note, as written by the converter
const STEP_SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

interface XmlNote {
  measure: number; // 0-based ordinal
  staff: number;
  midi: number | null; // null = rest
  duration: number;
  chord: boolean;
  type: string | null;
  dots: number;
  accidental: string | null;
  tieStart: boolean;
  tieStop: boolean;
  fingering: string | null;
  beams: string[];
  wholeBarRest: boolean;
}

function parseXml(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  expect(doc.querySelector('parsererror')).toBeNull();
  return doc;
}

function notesOf(xml: string): XmlNote[] {
  const notes: XmlNote[] = [];
  parseXml(xml)
    .querySelectorAll('measure')
    .forEach((measure, index) => {
      measure.querySelectorAll('note').forEach((note) => {
        const text = (selector: string): string | null => note.querySelector(selector)?.textContent ?? null;
        const pitch = note.querySelector('pitch');
        notes.push({
          measure: index,
          staff: Number(text('staff')),
          midi: pitch
            ? 12 * (Number(text('pitch > octave')) + 1) + STEP_SEMITONES[text('pitch > step')!] + Number(text('pitch > alter') ?? 0)
            : null,
          duration: Number(text('duration')),
          chord: note.querySelector('chord') !== null,
          type: text('type'),
          dots: note.querySelectorAll('dot').length,
          accidental: text('accidental'),
          tieStart: note.querySelector('tie[type="start"]') !== null,
          tieStop: note.querySelector('tie[type="stop"]') !== null,
          fingering: text('fingering'),
          beams: [...note.querySelectorAll('beam')].map((beam) => beam.textContent!),
          wholeBarRest: note.querySelector('rest[measure="yes"]') !== null,
        });
      });
    });
  return notes;
}

/** MIDI pitches of the sounding notes of one staff in order (tie continuations left out). */
function melody(xml: string, staff: number): number[] {
  return notesOf(xml)
    .filter((note) => note.staff === staff && note.midi !== null && !note.tieStop)
    .map((note) => note.midi!);
}

function song(overrides: Partial<SimpleSong>): SimpleSong {
  return { title: 'Test', ...overrides };
}

const rightHand = (xml: string): XmlNote[] => notesOf(xml).filter((note) => note.staff === 1);
const accidentals = (xml: string): (string | null)[] => rightHand(xml).map((note) => note.accidental);

describe('simpleToMusicXml', () => {
  it('writes a two-staff piano part with clefs, key, time and tempo', () => {
    const xml = simpleToMusicXml(
      song({ title: 'A & B <Test>', composer: 'Me', key: 'G', time: '3/4', tempo: 90, right: 'G4/q A4 B4', left: 'G2/h.' }),
    );
    const doc = parseXml(xml);
    expect(doc.querySelector('work-title')!.textContent).toBe('A & B <Test>');
    expect(doc.querySelector('creator[type="composer"]')!.textContent).toBe('Me');
    expect(doc.querySelectorAll('part').length).toBe(1);
    expect(doc.querySelector('staves')!.textContent).toBe('2');
    expect(doc.querySelector('clef[number="1"] sign')!.textContent).toBe('G');
    expect(doc.querySelector('clef[number="2"] sign')!.textContent).toBe('F');
    expect(doc.querySelector('fifths')!.textContent).toBe('1');
    expect(doc.querySelector('beats')!.textContent).toBe('3');
    expect(doc.querySelector('beat-type')!.textContent).toBe('4');
    expect(doc.querySelector('divisions')!.textContent).toBe(String(DIVISIONS));
    expect(doc.querySelector('sound')!.getAttribute('tempo')).toBe('90');
    expect(doc.querySelector('metronome beat-unit')!.textContent).toBe('quarter');
    expect(doc.querySelector('metronome per-minute')!.textContent).toBe('90');
    expect(doc.querySelector('barline bar-style')!.textContent).toBe('light-heavy');
  });

  it('rewinds with <backup> by exactly one bar between the hands', () => {
    const xml = simpleToMusicXml(song({ time: '3/4', right: 'G4/q A4 B4 | C5/h.', left: 'G2/h. | C3/q E3 G3' }));
    const doc = parseXml(xml);
    const measures = [...doc.querySelectorAll('measure')];
    expect(measures.length).toBe(2);
    for (const measure of measures) {
      expect(measure.querySelector('backup duration')!.textContent).toBe(String(3 * DIVISIONS));
      // The left hand (staff 2) follows the backup element.
      const order = [...measure.children].filter((el) => el.tagName === 'note' || el.tagName === 'backup');
      const backupAt = order.findIndex((el) => el.tagName === 'backup');
      expect(order.slice(0, backupAt).every((el) => el.querySelector('staff')!.textContent === '1')).toBe(true);
      expect(order.slice(backupAt + 1).every((el) => el.querySelector('staff')!.textContent === '2')).toBe(true);
    }
    for (const staff of [1, 2]) {
      for (const measure of [0, 1]) {
        const total = notesOf(xml)
          .filter((note) => note.staff === staff && note.measure === measure && !note.chord)
          .reduce((sum, note) => sum + note.duration, 0);
        expect(total).toBe(3 * DIVISIONS);
      }
    }
  });

  it('supports every note length, dots and lengths carried over from the previous note', () => {
    const xml = simpleToMusicXml(
      song({ right: 'C4/w | C4/h D4/h | C4/q D4 E4/8 F4 G4/16 A4 B4/32 C5 D5 E5 | C4/q. D4/8 E4/h | C4/q.. D4/16 E4/h | C4/1 | C4/2 D4/4 E4' }),
    );
    const right = rightHand(xml);
    expect(right.filter((n) => n.measure === 2).map((n) => [n.type, n.duration])).toEqual([
      ['quarter', 32],
      ['quarter', 32],
      ['eighth', 16],
      ['eighth', 16],
      ['16th', 8],
      ['16th', 8],
      ['32nd', 4],
      ['32nd', 4],
      ['32nd', 4],
      ['32nd', 4],
    ]);
    expect(right.filter((n) => n.measure === 3).map((n) => [n.type, n.dots, n.duration])).toEqual([
      ['quarter', 1, 48],
      ['eighth', 0, 16],
      ['half', 0, 64],
    ]);
    expect(right.filter((n) => n.measure === 4).map((n) => [n.type, n.dots, n.duration])).toEqual([
      ['quarter', 2, 56],
      ['16th', 0, 8],
      ['half', 0, 64],
    ]);
    expect(right.filter((n) => n.measure === 5).map((n) => n.type)).toEqual(['whole']);
    expect(right.filter((n) => n.measure === 6).map((n) => n.type)).toEqual(['half', 'quarter', 'quarter']);
  });

  it('writes rests, whole-bar rests and fills a missing hand with rests', () => {
    const xml = simpleToMusicXml(song({ time: '3/4', right: 'C4/q r/q r/8 r | R | C4/h.' }));
    const notes = notesOf(xml);
    const right = notes.filter((n) => n.staff === 1);
    expect(right.map((n) => n.midi)).toEqual([60, null, null, null, null, 60]);
    expect(right[4]).toMatchObject({ wholeBarRest: true, duration: 3 * DIVISIONS, type: null });
    expect(right[1]).toMatchObject({ wholeBarRest: false, type: 'quarter' });
    const left = notes.filter((n) => n.staff === 2);
    expect(left.length).toBe(3);
    expect(left.every((n) => n.wholeBarRest && n.duration === 3 * DIVISIONS)).toBe(true);
  });

  it('writes chords low to high with <chord/> on every note but the first', () => {
    const xml = simpleToMusicXml(song({ right: '[G4 C4 E4]/h [D4 F#4]/h' }));
    const right = rightHand(xml);
    expect(right.map((n) => [n.midi, n.chord, n.duration])).toEqual([
      [60, false, 64],
      [64, true, 64],
      [67, true, 64],
      [62, false, 64],
      [66, true, 64],
    ]);
  });

  it('writes fingerings, per chord note in the order written', () => {
    const xml = simpleToMusicXml(song({ right: 'C4/q:1 D4:2 [E4 G4]/h:35' }));
    expect(rightHand(xml).map((n) => n.fingering)).toEqual(['1', '2', '3', '5']);
  });

  describe('accidentals', () => {
    it('shows none for notes that belong to the key signature', () => {
      const xml = simpleToMusicXml(song({ key: 'G', right: 'F#4/q G4 A4 F#5' }));
      expect(accidentals(xml)).toEqual([null, null, null, null]);
      expect(melody(xml, 1)).toEqual([66, 67, 69, 78]);
    });

    it('shows a natural against the key signature, once per bar and per octave', () => {
      const xml = simpleToMusicXml(song({ key: 'G', right: 'F4/q F4 F5 F#4 | F4/q F#4 F#4 F4' }));
      expect(accidentals(xml)).toEqual(['natural', null, 'natural', 'sharp', 'natural', 'sharp', null, 'natural']);
    });

    it('remembers an accidental until the end of the bar and cancels it explicitly', () => {
      const xml = simpleToMusicXml(song({ right: 'C#4/q C#4 C4 C4 | C#4/q Db4 D4 Bb3 | Bb3/q B3 Bb4 B4' }));
      expect(accidentals(xml)).toEqual([
        'sharp', null, 'natural', null,
        'sharp', 'flat', 'natural', 'flat',
        'flat', 'natural', 'flat', 'natural',
      ]);
    });

    it('handles flat keys and double accidentals', () => {
      const xml = simpleToMusicXml(song({ key: 'Eb', right: 'Bb4/q B4 Ab4 A4 | F##4/q Bbb4 Eb4 E4' }));
      expect(accidentals(xml)).toEqual([null, 'natural', null, 'natural', 'double-sharp', 'flat-flat', null, 'natural']);
      expect(melody(xml, 1)).toEqual([70, 71, 68, 69, 67, 69, 63, 64]);
    });

    it('keeps the two staves independent', () => {
      const xml = simpleToMusicXml(song({ right: 'C#4/h C#4', left: 'C#4/h C#4' }));
      expect(notesOf(xml).map((n) => n.accidental)).toEqual(['sharp', null, 'sharp', null]);
    });
  });

  describe('ties', () => {
    it('marks the start and the stop of a tie, also across a bar line and in chains', () => {
      const xml = simpleToMusicXml(song({ right: 'C4/h C4/h~ | C4/w~ | C4/h r/h' }));
      expect(rightHand(xml).map((n) => [n.tieStart, n.tieStop])).toEqual([
        [false, false],
        [true, false],
        [true, true],
        [false, true],
        [false, false],
      ]);
      const doc = parseXml(xml);
      expect(doc.querySelectorAll('notations > tied[type="start"]').length).toBe(2);
      expect(doc.querySelectorAll('notations > tied[type="stop"]').length).toBe(2);
    });

    it('ties all notes of a chord, or only the marked ones', () => {
      const all = simpleToMusicXml(song({ right: '[C4 E4]/h~ [C4 E4]/h' }));
      expect(rightHand(all).map((n) => n.tieStart)).toEqual([true, true, false, false]);
      expect(rightHand(all).map((n) => n.tieStop)).toEqual([false, false, true, true]);
      const one = simpleToMusicXml(song({ right: '[C4~ E4]/h [C4 F4]/h' }));
      expect(rightHand(one).map((n) => n.tieStart)).toEqual([true, false, false, false]);
      expect(rightHand(one).map((n) => n.tieStop)).toEqual([false, false, true, false]);
    });

    it('does not repeat the accidental on a tied note, but needs it again later in the new bar', () => {
      const xml = simpleToMusicXml(song({ right: 'C4/h F#4/h~ | F#4/h F#4/h' }));
      expect(accidentals(xml)).toEqual([null, 'sharp', null, 'sharp']);
    });

    it('rejects ties that lead nowhere', () => {
      expect(() => simpleToMusicXml(song({ right: 'C4/h~ D4/h' }))).toThrow(
        'Bar 1 of the right hand: "D4/h" must contain C4, because the note before it is tied (C4~).',
      );
      expect(() => simpleToMusicXml(song({ right: 'C4/h~ r/h' }))).toThrow(/cannot follow a tie/);
      expect(() => simpleToMusicXml(song({ right: 'C4/h C4/h~' }))).toThrow('The right hand ends with a tie (C4~) that leads nowhere.');
      expect(() => simpleToMusicXml(song({ right: 'r/h~ C4/h' }))).toThrow(/is a rest and cannot be tied/);
    });
  });

  describe('pickup bar', () => {
    it('numbers the pickup bar 0 and marks it implicit', () => {
      const xml = simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/q | G4/h. | G4/h', left: 'r/q | G2/h. | G2/h' }));
      const measures = [...parseXml(xml).querySelectorAll('measure')];
      expect(measures.map((m) => m.getAttribute('number'))).toEqual(['0', '1', '2']);
      expect(measures.map((m) => m.getAttribute('implicit'))).toEqual(['yes', null, null]);
      expect(measures.map((m) => m.querySelector('backup duration')!.textContent)).toEqual(['32', '96', '64']);
    });

    it('accepts a full last bar and sizes whole-bar rests to the bar they are in', () => {
      const xml = simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/q | G4/h. | G4/h.', left: 'R | R | R' }));
      expect(notesOf(xml).filter((n) => n.staff === 2).map((n) => n.duration)).toEqual([32, 96, 96]);
      const short = simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/q | G4/h. | G4/h', left: 'R | R | R' }));
      expect(notesOf(short).filter((n) => n.staff === 2).map((n) => n.duration)).toEqual([32, 96, 64]);
    });

    it('explains wrong pickup bars', () => {
      expect(() => simpleToMusicXml(song({ time: '3/4', right: 'D4/q | G4/h.' }))).toThrow(
        'Bar 1 of the right hand has 1 beats, expected 3. If the song starts with an upbeat, add "pickup": true.',
      );
      expect(() => simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/h. | G4/h.' }))).toThrow(
        'Bar 1 of the right hand has 3 beats, but "pickup" is true: the first bar must be shorter than a full bar of 3 beats.',
      );
      expect(() => simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/q | G4/h. | G4/q' }))).toThrow(
        'Bar 3 of the right hand has 1 beats, expected 3 (or 2 to complete the pickup bar).',
      );
      expect(() => simpleToMusicXml(song({ time: '3/4', pickup: true, right: 'D4/q | G4/h.', left: 'r/8 | G2/h.' }))).toThrow(
        'Bar 1 of the left hand has 0.5 beats, but the right hand has 1 in the same bar. Both hands must be equally long.',
      );
      expect(() => simpleToMusicXml(song({ pickup: true, right: 'R | C4/w', left: 'R | C3/w' }))).toThrow(/pickup bar/);
    });
  });

  describe('bar length validation', () => {
    it('reports the bar, the hand and the number of beats', () => {
      expect(() => simpleToMusicXml(song({ right: 'C4/q D4 E4 F4 | C4/q D4 E4 F4/8 | C4/w' }))).toThrow(
        'Bar 2 of the right hand has 3.5 beats, expected 4.',
      );
      expect(() => simpleToMusicXml(song({ right: 'C4/w | C4/w', left: 'C3/w | C3/w D3/q' }))).toThrow(
        'Bar 2 of the left hand has 5 beats, expected 4.',
      );
      expect(() => simpleToMusicXml(song({ time: '6/8', right: 'C4/q. D4/q' }))).toThrow(
        'Bar 1 of the right hand has 5 beats, expected 6.',
      );
      expect(() => simpleToMusicXml(song({ time: '3/8', right: 'C4/16 D4 E4 F4 G4' }))).toThrow(
        'Bar 1 of the right hand has 2.5 beats, expected 3.',
      );
    });

    it('requires the same number of bars in both hands', () => {
      expect(() => simpleToMusicXml(song({ right: 'C4/w | C4/w', left: 'C3/w' }))).toThrow(
        'The right hand has 2 bars but the left hand has 1.',
      );
    });

    it('rejects empty bars but tolerates bar lines at the edges of a line', () => {
      expect(() => simpleToMusicXml(song({ right: 'C4/w | | C4/w' }))).toThrow('Bar 2 of the right hand is empty.');
      const xml = simpleToMusicXml(song({ right: ['| C4/w | D4/w |', 'E4/w ||'] }));
      expect(melody(xml, 1)).toEqual([60, 62, 64]);
    });
  });

  describe('token validation', () => {
    const bad = (right: string): (() => string) => () => simpleToMusicXml(song({ right }));

    it('explains malformed notes', () => {
      expect(bad('H4/q C4 C4 C4')).toThrow('Bar 1 of the right hand: "H4/q" has "H4" where a note is expected.');
      expect(bad('C4/w | c4/w')).toThrow('Bar 2 of the right hand: "c4/w" must use an upper-case note name (C4)');
      expect(bad('C/w')).toThrow(/missing the octave number/);
      expect(bad('C4/x')).toThrow('has an unknown length "x". Use w, h, q, 8, 16 or 32');
      expect(bad('C4/q...')).toThrow(/unknown length/);
      expect(bad('C4q')).toThrow(/where a note is expected/);
      expect(bad('C9/w')).toThrow(/outside the piano's range/);
      expect(bad('A0/w')).not.toThrow();
      expect(bad('G#0/w')).toThrow(/outside the piano's range/);
    });

    it('explains malformed chords, fingerings and whole-bar rests', () => {
      expect(bad('[C4 E4/w')).toThrow(/missing the closing "\]"/);
      expect(bad('[C4]/w')).toThrow(/needs at least two notes/);
      expect(bad('[C4 B#3]/w')).toThrow(/same key twice/);
      expect(bad('[C4 E4]/w:1')).toThrow('has 1 fingering digit(s) for 2 note(s)');
      expect(bad('C4/w:6')).toThrow(/invalid fingering/);
      expect(bad('r/w:1')).toThrow(/rest and cannot have a fingering/);
      expect(bad('R C4/w')).toThrow(/whole-bar rest and must be alone/);
      expect(bad('clef:alto C4/w')).toThrow(/Use clef:treble or clef:bass/);
    });
  });

  describe('header validation', () => {
    it('reads key names and numbers', () => {
      const fifths = (key: string | number): string =>
        parseXml(simpleToMusicXml(song({ key, right: 'r/w' }))).querySelector('fifths')!.textContent!;
      expect(['C', 'G', 'D', 'F', 'Bb', 'Eb', 'F#', 'Gb', 'C#', 'Cb'].map(fifths)).toEqual(
        ['0', '1', '2', '-1', '-2', '-3', '6', '-6', '7', '-7'],
      );
      expect(['Am', 'Em', 'Dm', 'C minor', 'F#m', 'Bbm', 'G major', 'Amin'].map(fifths)).toEqual(
        ['0', '1', '-1', '-3', '3', '-5', '1', '0'],
      );
      expect([0, 3, -4].map(fifths)).toEqual(['0', '3', '-4']);
      expect(parseXml(simpleToMusicXml(song({ key: 'Am', right: 'r/w' }))).querySelector('mode')!.textContent).toBe('minor');
      expect(() => simpleToMusicXml(song({ key: 'H', right: 'r/w' }))).toThrow(/"key" must be a key name/);
      expect(() => simpleToMusicXml(song({ key: 'E#', right: 'r/w' }))).toThrow(/"key" must be a key name/);
      expect(() => simpleToMusicXml(song({ key: 8, right: 'r/w' }))).toThrow(/between -7/);
    });

    it('counts the tempo in beats of the time signature', () => {
      const doc = parseXml(simpleToMusicXml(song({ time: '3/8', tempo: 120, right: 'C4/q.' })));
      expect(doc.querySelector('metronome beat-unit')!.textContent).toBe('eighth');
      expect(doc.querySelector('metronome per-minute')!.textContent).toBe('120');
      expect(doc.querySelector('sound')!.getAttribute('tempo')).toBe('60');
      const cut = parseXml(simpleToMusicXml(song({ time: '2/2', tempo: 60, right: 'C4/w' })));
      expect(cut.querySelector('metronome beat-unit')!.textContent).toBe('half');
      expect(cut.querySelector('sound')!.getAttribute('tempo')).toBe('120');
      expect(parseXml(simpleToMusicXml(song({ right: 'C4/w' }))).querySelector('sound')!.getAttribute('tempo')).toBe('100');
    });

    it('rejects bad header fields', () => {
      expect(() => simpleToMusicXml(song({ time: '4/5', right: 'C4/w' }))).toThrow(/"time" must be a time signature/);
      expect(() => simpleToMusicXml(song({ tempo: 5, right: 'C4/w' }))).toThrow(/"tempo" must be a number/);
      expect(() => simpleToMusicXml(song({ title: ' ', right: 'C4/w' }))).toThrow(/"title" is required/);
      expect(() => simpleToMusicXml(song({}))).toThrow(/needs notes/);
      expect(() => simpleToMusicXml({ title: 'x', right: 'C4/w', difficulty: 4 } as unknown as SimpleSong)).toThrow(/"difficulty"/);
      expect(() => simpleToMusicXml({ title: 'x', right: 'C4/w', tmepo: 90 } as unknown as SimpleSong)).toThrow(
        'Unknown field "tmepo".',
      );
    });
  });

  it('changes clef inside a hand and uses a leading clef as the initial one', () => {
    const xml = simpleToMusicXml(song({ right: 'C4/h clef:bass C3/h | clef:treble C5/w', left: 'clef:treble C4/w | C4/w' }));
    const doc = parseXml(xml);
    expect(doc.querySelector('measure > attributes:first-child clef[number="2"] sign')!.textContent).toBe('G');
    const changes = [...doc.querySelectorAll('measure > attributes')].slice(1);
    expect(changes.map((a) => [a.querySelector('clef')!.getAttribute('number'), a.querySelector('sign')!.textContent])).toEqual([
      ['1', 'F'],
      ['1', 'G'],
    ]);
    expect(changes[0].previousElementSibling!.querySelector('octave')!.textContent).toBe('4');
  });

  it('beams short notes within a beat', () => {
    const eighths = simpleToMusicXml(song({ right: 'C4/8 D4 E4 F4 G4/q A4/8 r/8' }));
    expect(rightHand(eighths).map((n) => n.beams)).toEqual([['begin'], ['end'], ['begin'], ['end'], [], [], []]);
    const mixed = simpleToMusicXml(song({ right: 'C4/8. D4/16 E4/16 F4 G4 A4 B4/16 C5/8. r/q' }));
    expect(rightHand(mixed).map((n) => n.beams)).toEqual([
      ['begin'],
      ['end', 'backward hook'],
      ['begin', 'begin'],
      ['continue', 'continue'],
      ['continue', 'continue'],
      ['end', 'end'],
      ['begin', 'forward hook'],
      ['end'],
      [],
    ]);
    const compound = simpleToMusicXml(song({ time: '6/8', right: 'C4/8 D4 E4 F4 G4 A4' }));
    expect(rightHand(compound).map((n) => n.beams[0])).toEqual(['begin', 'continue', 'end', 'begin', 'continue', 'end']);
  });
});

describe('parseSimpleSong', () => {
  it('returns the validated song', () => {
    const parsed = parseSimpleSong('{ "title": "T", "difficulty": 2, "right": "C4/w" }');
    expect(parsed).toEqual({ title: 'T', difficulty: 2, right: 'C4/w' });
  });

  it('rejects invalid JSON and non-objects with a readable message', () => {
    expect(() => parseSimpleSong('{ "title": ')).toThrow(/^The song file is not valid JSON/);
    expect(() => parseSimpleSong('[1, 2]')).toThrow(/must be a JSON object/);
    expect(() => parseSimpleSong('{ "title": "T", "right": "C4/q" }')).toThrow('Bar 1 of the right hand has 1 beats, expected 4.');
  });
});

describe('built-in songs', () => {
  const index = JSON.parse(readFileSync(join(SONG_DIR, 'index.json'), 'utf8')) as SongMeta[];
  const load = (id: string): { song: SimpleSong; xml: string } => {
    const parsed = parseSimpleSong(readFileSync(join(SONG_DIR, `${id}.json`), 'utf8'));
    return { song: parsed, xml: simpleToMusicXml(parsed) };
  };
  const bars = (xml: string): number => parseXml(xml).querySelectorAll('measure').length;

  it('lists every song file, easy to hard, with matching metadata', () => {
    const files = readdirSync(SONG_DIR).filter((name) => name !== 'index.json').sort();
    expect(index.map((meta) => meta.file!.replace('songs/', '')).sort()).toEqual(files);
    expect(new Set(index.map((meta) => meta.id)).size).toBe(index.length);
    const difficulties = index.map((meta) => meta.difficulty!);
    expect(difficulties).toEqual([...difficulties].sort());
    for (const meta of index) {
      const { song: parsed } = load(meta.id);
      expect(meta.format).toBe('simple');
      expect(meta.file).toBe(`songs/${meta.id}.json`);
      expect(meta.title).toBe(parsed.title);
      expect(meta.composer).toBe(parsed.composer);
      expect(meta.difficulty).toBe(parsed.difficulty);
      expect(parsed.right && parsed.left).toBeTruthy();
    }
  });

  it('C major warm-up: scale up and down in both hands', () => {
    const { xml } = load('c-major-warm-up');
    expect(bars(xml)).toBe(11);
    const scale = [60, 62, 64, 65, 67, 69, 71, 72, 72, 71, 69, 67, 65, 64, 62, 60];
    expect(melody(xml, 1).slice(-19, -3)).toEqual(scale);
    expect(melody(xml, 2).slice(-18, -2)).toEqual(scale.map((midi) => midi - 12));
  });

  it('Twinkle, Twinkle, Little Star', () => {
    const { xml } = load('twinkle-twinkle');
    expect(bars(xml)).toBe(12);
    const a = [60, 60, 67, 67, 69, 69, 67, 65, 65, 64, 64, 62, 62, 60];
    const b = [67, 67, 65, 65, 64, 64, 62];
    expect(melody(xml, 1)).toEqual([...a, ...b, ...b, ...a]);
  });

  it('Ode to Joy', () => {
    const { xml } = load('ode-to-joy');
    expect(bars(xml)).toBe(16);
    const E = 64, F = 65, G = 67, D = 62, C = 60, lowG = 55;
    const first = [E, E, F, G, G, F, E, D, C, C, D, E, E, D, D];
    const second = [E, E, F, G, G, F, E, D, C, C, D, E, D, C, C];
    const middle = [D, D, E, C, D, E, F, E, C, D, E, F, E, D, C, D, lowG];
    expect(melody(xml, 1)).toEqual([...first, ...second, ...middle, ...second]);
  });

  it('Minuet in G: G major, 3/4, 16 bars', () => {
    const { song: parsed, xml } = load('minuet-in-g');
    expect(parsed.time).toBe('3/4');
    expect(parseXml(xml).querySelector('fifths')!.textContent).toBe('1');
    expect(bars(xml)).toBe(16);
    expect(melody(xml, 1).slice(0, 9)).toEqual([74, 67, 69, 71, 72, 74, 67, 67, 76]);
    expect(melody(xml, 1).at(-1)).toBe(67);
    expect(melody(xml, 2).slice(0, 5)).toEqual([55, 59, 62, 57, 59]);
    expect(melody(xml, 2).slice(-2)).toEqual([55, 43]);
    // Every F in the excerpt is an F sharp from the key signature: no accidentals at all.
    expect(notesOf(xml).every((note) => note.accidental === null)).toBe(true);
  });

  it('Prelude in C major: 35 bars; every bar spells its harmony twice', () => {
    const { xml } = load('prelude-in-c');
    expect(bars(xml)).toBe(35);
    const notes = notesOf(xml);
    for (let bar = 0; bar < 32; bar++) {
      const left = notes.filter((n) => n.measure === bar && n.staff === 2 && !n.tieStop).map((n) => n.midi);
      const right = notes.filter((n) => n.measure === bar && n.staff === 1 && n.midi !== null).map((n) => n.midi);
      expect(left.length).toBe(4);
      expect(left.slice(0, 2)).toEqual(left.slice(2));
      expect(right.length).toBe(12);
      const figure = right.slice(0, 3);
      expect(right).toEqual([...figure, ...figure, ...figure, ...figure]);
      // The five notes of the broken chord rise from the bass.
      const chord = [...left.slice(0, 2), ...figure] as number[];
      expect(chord).toEqual([...chord].sort((x, y) => x - y));
    }
    const chordOfBar = (bar: number): number[] => [
      ...new Set(notes.filter((n) => n.measure === bar && n.midi !== null).map((n) => n.midi! % 12)),
    ].sort((x, y) => x - y);
    expect(chordOfBar(0)).toEqual([0, 4, 7]); // C
    expect(chordOfBar(1)).toEqual([0, 2, 5, 9]); // Dm7/C
    expect(chordOfBar(2)).toEqual([2, 5, 7, 11]); // G7/B
    expect(chordOfBar(10)).toEqual([2, 7, 11]); // G
    expect(chordOfBar(18)).toEqual([0, 4, 7]); // C
    expect(chordOfBar(22)).toEqual([0, 2, 5, 8, 11]); // Ab – F – B – C – D
    expect(chordOfBar(31)).toEqual([0, 4, 7, 10]); // C7
    expect(chordOfBar(34)).toEqual([0, 4, 7]); // final C major chord
    expect(notes.filter((n) => n.measure === 34 && n.staff === 2).map((n) => n.midi)).toEqual([36, 48]);
  });

  it('Für Elise: 3/8 with a pickup of two sixteenths', () => {
    const { song: parsed, xml } = load('fur-elise');
    expect(parsed.pickup).toBe(true);
    expect(parseXml(xml).querySelector('measure')!.getAttribute('implicit')).toBe('yes');
    expect(bars(xml)).toBe(9);
    expect(melody(xml, 1).slice(0, 13)).toEqual([76, 75, 76, 75, 76, 71, 74, 72, 69, 60, 64, 69, 71]);
    expect(rightHand(xml).slice(0, 8).map((n) => n.accidental)).toEqual([null, 'sharp', null, 'sharp', null, null, 'natural', null]);
    expect(melody(xml, 1).at(-1)).toBe(69);
    expect(melody(xml, 2).slice(0, 6)).toEqual([45, 52, 57, 40, 52, 56]);
  });
});
