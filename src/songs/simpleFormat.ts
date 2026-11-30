/**
 * SIMPLE SONG FORMAT
 * ==================
 * A song is one JSON file that can be written by hand. It is converted to two-staff piano
 * sheet music (MusicXML) when the song is opened.
 *
 *   {
 *     "title": "Ode to Joy",
 *     "composer": "Ludwig van Beethoven",
 *     "difficulty": 1,
 *     "tempo": 100,
 *     "time": "4/4",
 *     "key": "C",
 *     "right": [
 *       "E4/q E4 F4 G4 | G4 F4 E4 D4 | C4 C4 D4 E4 | E4/q. D4/8 D4/h"
 *     ],
 *     "left": [
 *       "C3/w | G3/w | C3/w | [C3 G3]/h [B2 G3]/h"
 *     ]
 *   }
 *
 * Fields
 * ------
 *   title       required.
 *   composer    optional.
 *   difficulty  optional: 1 (easy), 2 or 3 (hard).
 *   tempo       beats per minute, where a beat is the bottom number of the time signature
 *               (a quarter note in 4/4 and 3/4, an eighth note in 3/8 and 6/8). Default 100.
 *   time        time signature, e.g. "4/4", "3/4", "6/8". Default "4/4".
 *   key         key signature: a name ("C", "G", "Bb", "F#", "Am", "Em", "C minor") or the
 *               number of sharps (positive) or flats (negative), e.g. 1 for G major, -3 for
 *               E-flat major. Default "C".
 *   pickup      true when the song starts with an upbeat: the first bar may then be shorter
 *               than a full bar, and the last bar may be shortened by the same amount.
 *   right, left the notes of each hand: one string, or a list of strings (use one per line of
 *               music to keep the file readable). At least one hand is required; a missing
 *               hand is filled with rests. Both hands must have the same number of bars.
 *   comment     free text, ignored.
 *
 * Notes
 * -----
 * Bars are separated by "|", the notes inside a bar by spaces. Every bar must be exactly full.
 *
 *   C4/q          note: name, octave, "/", length. C4 is middle C; the octave number changes
 *                 at C (… A3 B3 C4 D4 …). Note names are upper-case.
 *   F#4  Bb3      sharp "#" and flat "b" (also "##" and "bb"). Always write the note you
 *                 actually play: in G major the F sharp is still written F#4, and a plain F4
 *                 means F natural. The sheet shows the right accidentals automatically.
 *   lengths       w = whole, h = half, q = quarter, 8 = eighth, 16 = sixteenth, 32;
 *                 add "." for a dotted note (q. = dotted quarter), ".." for double-dotted.
 *                 The length may be left out: the note then gets the length of the note
 *                 before it ("C4/q D4 E4 F4" is four quarter notes).
 *   r/q           rest of the given length.
 *   R             a whole bar of rest, whatever the time signature (alone in its bar).
 *   [C4 E4 G4]/h  chord: notes played together.
 *   C4/h~         tie: the note is held into the next note, which must be the same pitch
 *                 (also across a bar line). In a chord, "[C4 E4]/h~" ties every note and
 *                 "[C4~ E4]/h" only the C.
 *   C4/q:1        fingering, 1 = thumb … 5 = little finger. For a chord give one digit per
 *                 note in the order written: "[C4 E4 G4]/h:135".
 *   clef:bass     switch this hand's staff to the bass clef (or "clef:treble") from here on.
 *                 The right hand starts in the treble clef, the left hand in the bass clef.
 *
 * Not supported: triplets, grace notes, repeats, several independent voices in one hand,
 * changes of key, time or tempo. Use a MusicXML file for such pieces.
 */

export interface SimpleSong {
  title: string;
  composer?: string;
  difficulty?: 1 | 2 | 3;
  tempo?: number;
  time?: string;
  key?: string | number;
  pickup?: boolean;
  right?: string | string[];
  left?: string | string[];
  comment?: string;
}

type HandName = 'right' | 'left';
type Clef = 'treble' | 'bass';

const FIELDS = ['title', 'composer', 'difficulty', 'tempo', 'time', 'key', 'pickup', 'right', 'left', 'comment'];
const HANDS: HandName[] = ['right', 'left'];

/** Ticks per whole note: fine enough for a double-dotted 32nd. */
const WHOLE = 128;
const DIVISIONS = WHOLE / 4;

interface Length {
  type: string; // MusicXML <type>
  ticks: number;
  beamLevel: number; // number of beams/flags, 0 for a quarter and longer
}

const LENGTHS: Record<string, Length> = {
  w: { type: 'whole', ticks: 128, beamLevel: 0 },
  h: { type: 'half', ticks: 64, beamLevel: 0 },
  q: { type: 'quarter', ticks: 32, beamLevel: 0 },
  '8': { type: 'eighth', ticks: 16, beamLevel: 1 },
  '16': { type: '16th', ticks: 8, beamLevel: 2 },
  '32': { type: '32nd', ticks: 4, beamLevel: 3 },
};
LENGTHS['1'] = LENGTHS.w;
LENGTHS['2'] = LENGTHS.h;
LENGTHS['4'] = LENGTHS.q;

const BEAT_UNITS: Record<number, string> = { 2: 'half', 4: 'quarter', 8: 'eighth', 16: '16th' };

const MAJOR_KEYS = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
const MINOR_KEYS = ['Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#'];
const SHARP_ORDER = 'FCGDAEB';
const SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const ALTERS: Record<string, number> = { '': 0, '#': 1, '##': 2, b: -1, bb: -2 };
const ACCIDENTALS: Record<number, string> = {
  [-2]: 'flat-flat',
  [-1]: 'flat',
  0: 'natural',
  1: 'sharp',
  2: 'double-sharp',
};

interface PitchSpec {
  step: string;
  alter: number;
  octave: number;
  midi: number;
  name: string; // as written, for error messages
  tieStart: boolean;
  tieStop: boolean;
  finger?: number;
}

interface NoteItem {
  kind: 'note';
  pitches: PitchSpec[]; // low → high
  length: Length;
  dots: number;
  ticks: number;
  start: number; // ticks from the start of the bar
  beams: string[]; // MusicXML beam value per level, filled by assignBeams()
}
interface RestItem {
  kind: 'rest';
  length: Length | null; // null: whole-bar rest
  dots: number;
  ticks: number;
  start: number;
}
interface ClefItem {
  kind: 'clef';
  clef: Clef;
}
type Item = NoteItem | RestItem | ClefItem;

interface Bar {
  items: Item[];
  ticks: number;
  wholeBarRest: boolean;
}

interface HandPart {
  clef: Clef;
  bars: Bar[];
}

interface Compiled {
  title: string;
  composer?: string;
  tempo: number;
  beats: number;
  beatType: number;
  fifths: number;
  minor: boolean;
  pickup: boolean;
  barTicks: number[];
  hands: Record<HandName, HandPart>;
}

/** Parses and fully validates a simple-format song file. Throws an Error with a readable message. */
export function parseSimpleSong(text: string): SimpleSong {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`The song file is not valid JSON: ${(error as Error).message}`);
  }
  compile(data);
  return data as SimpleSong;
}

/** Converts a simple-format song to a two-staff piano MusicXML document. Validates like parseSimpleSong(). */
export function simpleToMusicXml(song: SimpleSong): string {
  return writeMusicXml(compile(song));
}

/* ───────────────────────── Validation / compilation ───────────────────────── */

function compile(data: unknown): Compiled {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('A song must be a JSON object: { "title": …, "right": …, "left": … }.');
  }
  const song = data as Record<string, unknown>;
  for (const field of Object.keys(song)) {
    if (!FIELDS.includes(field)) {
      throw new Error(`Unknown field "${field}". Known fields: ${FIELDS.join(', ')}.`);
    }
  }

  if (typeof song.title !== 'string' || !song.title.trim()) {
    throw new Error('"title" is required and must be text.');
  }
  if (song.composer !== undefined && typeof song.composer !== 'string') {
    throw new Error('"composer" must be text.');
  }
  if (song.comment !== undefined && typeof song.comment !== 'string') {
    throw new Error('"comment" must be text.');
  }
  if (song.difficulty !== undefined && ![1, 2, 3].includes(song.difficulty as number)) {
    throw new Error('"difficulty" must be 1, 2 or 3.');
  }
  if (song.pickup !== undefined && typeof song.pickup !== 'boolean') {
    throw new Error('"pickup" must be true or false.');
  }
  const tempo = song.tempo ?? 100;
  if (typeof tempo !== 'number' || !(tempo >= 20 && tempo <= 400)) {
    throw new Error('"tempo" must be a number of beats per minute between 20 and 400.');
  }
  const { beats, beatType } = parseTime(song.time ?? '4/4');
  const { fifths, minor } = parseKey(song.key ?? 'C');
  const pickup = song.pickup === true;

  if (song.right === undefined && song.left === undefined) {
    throw new Error('A song needs notes: add a "right" and/or "left" field.');
  }
  const parts = {} as Record<HandName, HandPart | null>;
  for (const hand of HANDS) {
    parts[hand] = song[hand] === undefined ? null : parseHand(song[hand], hand);
  }
  const barCount = (parts.right ?? parts.left)!.bars.length;
  if (parts.right && parts.left && parts.right.bars.length !== parts.left.bars.length) {
    throw new Error(
      `The right hand has ${parts.right.bars.length} bars but the left hand has ${parts.left.bars.length}. ` +
        'Both hands need the same number of bars (use R for a bar of rest).',
    );
  }
  for (const hand of HANDS) {
    parts[hand] ??= {
      clef: hand === 'right' ? 'treble' : 'bass',
      bars: Array.from({ length: barCount }, () => wholeBarRest()),
    };
  }
  const hands = parts as Record<HandName, HandPart>;

  const barTicks = checkBarLengths(hands, barCount, beats, beatType, pickup);
  const beamWindow = beamWindowTicks(beats, beatType);
  for (const hand of HANDS) {
    hands[hand].bars.forEach((bar, index) => {
      if (bar.wholeBarRest) {
        bar.ticks = barTicks[index];
        (bar.items.find((item) => item.kind === 'rest') as RestItem).ticks = barTicks[index];
      }
      assignBeams(bar, beamWindow);
    });
  }

  return {
    title: song.title.trim(),
    composer: (song.composer as string | undefined)?.trim() || undefined,
    tempo,
    beats,
    beatType,
    fifths,
    minor,
    pickup,
    barTicks,
    hands,
  };
}

function parseTime(value: unknown): { beats: number; beatType: number } {
  const match = typeof value === 'string' ? /^\s*(\d{1,2})\s*\/\s*(\d{1,2})\s*$/.exec(value) : null;
  const beats = match ? Number(match[1]) : 0;
  const beatType = match ? Number(match[2]) : 0;
  if (!match || beats < 1 || beats > 24 || !(beatType in BEAT_UNITS)) {
    throw new Error(
      `"time" must be a time signature like "4/4", "3/4" or "6/8" (bottom number 2, 4, 8 or 16), not ${JSON.stringify(value)}.`,
    );
  }
  return { beats, beatType };
}

function parseKey(value: unknown): { fifths: number; minor: boolean } {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < -7 || value > 7) {
      throw new Error('"key" as a number must be between -7 (seven flats) and 7 (seven sharps).');
    }
    return { fifths: value, minor: false };
  }
  const match = typeof value === 'string' ? /^\s*([A-G][#b]?)\s*([A-Za-z]*)\s*$/.exec(value) : null;
  if (match) {
    const suffix = match[2] === 'M' ? 'major' : match[2].toLowerCase();
    const minor = ['m', 'min', 'minor'].includes(suffix);
    if (minor || ['', 'maj', 'major'].includes(suffix)) {
      const index = (minor ? MINOR_KEYS : MAJOR_KEYS).indexOf(match[1]);
      if (index >= 0) return { fifths: index - 7, minor };
    }
  }
  throw new Error(
    `"key" must be a key name like "C", "G", "Bb", "F#" or "Am", or a number of sharps/flats (-7 … 7), not ${JSON.stringify(value)}.`,
  );
}

function wholeBarRest(): Bar {
  return { items: [{ kind: 'rest', length: null, dots: 0, ticks: 0, start: 0 }], ticks: 0, wholeBarRest: true };
}

function parseHand(source: unknown, hand: HandName): HandPart {
  const lines = Array.isArray(source) ? source : [source];
  if (lines.some((line) => typeof line !== 'string')) {
    throw new Error(`"${hand}" must be a string of notes or a list of strings.`);
  }
  const barTexts: string[] = [];
  for (const line of lines as string[]) {
    // Bar lines at the edges of a line (including a closing "||") are decoration.
    const inner = line.trim().replace(/^\|+/, '').replace(/\|+$/, '');
    if (inner.trim()) barTexts.push(...inner.split('|'));
  }
  if (barTexts.length === 0) throw new Error(`The ${hand} hand has no notes.`);

  const part: HandPart = { clef: hand === 'right' ? 'treble' : 'bass', bars: [] };
  let previousLength = { length: LENGTHS.q, dots: 0 };
  let openTies: PitchSpec[] = [];

  barTexts.forEach((barText, barIndex) => {
    const where = `Bar ${barIndex + 1} of the ${hand} hand`;
    const tokens = barText.match(/\[[^\]]*\]\S*|\S+/g);
    if (!tokens) throw new Error(`${where} is empty. Use R for a whole bar of rest.`);

    const bar: Bar = { items: [], ticks: 0, wholeBarRest: false };
    for (const token of tokens) {
      const fail: Fail = (problem) => {
        throw new Error(`${where}: "${token}" ${problem}`);
      };

      if (token === 'R') {
        if (tokens.some((other) => other !== 'R' && !other.startsWith('clef:')) || bar.wholeBarRest) {
          fail('is a whole-bar rest and must be alone in its bar. Use r/q, r/h … for shorter rests.');
        }
        if (openTies.length) fail(`cannot follow a tie: ${openTies[0].name} is tied to the next note.`);
        bar.items.push(...wholeBarRest().items);
        bar.wholeBarRest = true;
        continue;
      }
      if (token.startsWith('clef:')) {
        const clef = token.slice(5);
        if (clef !== 'treble' && clef !== 'bass') fail('is not a clef. Use clef:treble or clef:bass.');
        if (barIndex === 0 && bar.items.length === 0) part.clef = clef as Clef;
        else bar.items.push({ kind: 'clef', clef: clef as Clef });
        continue;
      }

      const { head, lengthText, tie, fingering } = splitToken(token, fail);
      const { length, dots } = lengthText === undefined ? previousLength : parseLength(lengthText, fail);
      previousLength = { length, dots };
      const ticks = length.ticks * (2 - 1 / 2 ** dots);

      if (head === 'r') {
        if (tie) fail('is a rest and cannot be tied.');
        if (fingering !== undefined) fail('is a rest and cannot have a fingering.');
        if (openTies.length) fail(`cannot follow a tie: ${openTies[0].name} is tied to the next note.`);
        bar.items.push({ kind: 'rest', length, dots, ticks, start: bar.ticks });
        bar.ticks += ticks;
        continue;
      }

      const names = head.startsWith('[') ? head.slice(1, -1).trim().split(/\s+/) : [head];
      if (head.startsWith('[') && names.length < 2) fail('is a chord and needs at least two notes, e.g. [C4 E4 G4]/h.');
      const pitches = names.map((name) => parsePitch(name, fail));
      if (new Set(pitches.map((pitch) => pitch.midi)).size !== pitches.length) {
        fail('contains the same key twice.');
      }
      if (tie) pitches.forEach((pitch) => (pitch.tieStart = true));
      if (fingering !== undefined) {
        if (!/^[1-5]+$/.test(fingering)) fail('has an invalid fingering. Use the digits 1 (thumb) to 5, e.g. C4/q:1.');
        if (fingering.length !== pitches.length) {
          fail(`has ${fingering.length} fingering digit(s) for ${pitches.length} note(s). Give one digit per note.`);
        }
        pitches.forEach((pitch, i) => (pitch.finger = Number(fingering[i])));
      }
      for (const open of openTies) {
        const target = pitches.find((pitch) => pitch.step === open.step && pitch.alter === open.alter && pitch.octave === open.octave);
        if (!target) fail(`must contain ${open.name}, because the note before it is tied (${open.name}~).`);
        else target.tieStop = true;
      }
      openTies = pitches.filter((pitch) => pitch.tieStart);
      pitches.sort((a, b) => a.midi - b.midi);
      bar.items.push({ kind: 'note', pitches, length, dots, ticks, start: bar.ticks, beams: [] });
      bar.ticks += ticks;
    }
    part.bars.push(bar);
  });

  if (openTies.length) {
    throw new Error(`The ${hand} hand ends with a tie (${openTies[0].name}~) that leads nowhere.`);
  }
  return part;
}

type Fail = (problem: string) => never;

function splitToken(token: string, fail: Fail): { head: string; lengthText?: string; tie: boolean; fingering?: string } {
  let head: string;
  let tail: string;
  if (token.startsWith('[')) {
    const close = token.indexOf(']');
    if (close < 0) fail('is missing the closing "]" of the chord.');
    head = token.slice(0, close + 1);
    tail = token.slice(close + 1);
  } else {
    const cut = token.search(/[/:]/);
    head = cut < 0 ? token : token.slice(0, cut);
    tail = cut < 0 ? '' : token.slice(cut);
  }
  const match = /^(?:\/([^~:]*))?(~)?(?::(.*))?$/.exec(tail);
  if (!match) return fail('is not understood. A note looks like C4/q, F#4/8., [C4 E4 G4]/h or r/q.');
  return { head, lengthText: match[1], tie: match[2] !== undefined, fingering: match[3] };
}

function parseLength(text: string, fail: Fail): { length: Length; dots: number } {
  const match = /^([a-z0-9]+)(\.{0,2})$/.exec(text);
  const length = match ? LENGTHS[match[1]] : undefined;
  if (!match || !length) {
    return fail(`has an unknown length "${text}". Use w, h, q, 8, 16 or 32, with "." for dotted (q.).`);
  }
  return { length, dots: match[2].length };
}

function parsePitch(text: string, fail: Fail): PitchSpec {
  const match = /^([A-Ga-g])(##|bb|#|b)?(-?\d+)?(~)?$/.exec(text);
  if (!match) {
    return fail(`has "${text}" where a note is expected. Write the note name, then the octave: C4, F#4, Bb3; r is a rest.`);
  }
  if (match[1] !== match[1].toUpperCase()) {
    fail(`must use an upper-case note name (${match[1].toUpperCase()}${text.slice(1)}); a lower-case "b" means flat.`);
  }
  if (match[3] === undefined) fail(`is missing the octave number: middle C is C4 ("${text}").`);
  const alter = ALTERS[match[2] ?? ''];
  const octave = Number(match[3]);
  const midi = 12 * (octave + 1) + SEMITONES[match[1]] + alter;
  if (midi < 21 || midi > 108) fail(`is outside the piano's range (A0 … C8): "${text}".`);
  return {
    step: match[1],
    alter,
    octave,
    midi,
    name: text.replace('~', ''),
    tieStart: match[4] !== undefined,
    tieStop: false,
  };
}

/** Checks every bar against the time signature and returns the length of each bar in ticks. */
function checkBarLengths(
  hands: Record<HandName, HandPart>,
  barCount: number,
  beats: number,
  beatType: number,
  pickup: boolean,
): number[] {
  const beatTicks = WHOLE / beatType;
  const full = beats * beatTicks;
  const inBeats = (ticks: number): string => String(Number((ticks / beatTicks).toFixed(3)));
  const barTicks: number[] = [];

  for (let index = 0; index < barCount; index++) {
    const isPickup = pickup && index === 0;
    const isLast = index === barCount - 1 && barCount > 1;
    const shortLast = pickup && isLast ? full - barTicks[0] : null;
    let agreed: { hand: HandName; ticks: number } | null = null;

    for (const hand of HANDS) {
      const bar = hands[hand].bars[index];
      if (bar.wholeBarRest) continue;
      const where = `Bar ${index + 1} of the ${hand} hand`;
      const has = `${where} has ${inBeats(bar.ticks)} beats`;
      if (isPickup) {
        if (bar.ticks >= full) {
          throw new Error(
            `${has}, but "pickup" is true: the first bar must be shorter than a full bar of ${inBeats(full)} beats.`,
          );
        }
      } else if (bar.ticks !== full && bar.ticks !== shortLast) {
        const alternative = shortLast === null ? '' : ` (or ${inBeats(shortLast)} to complete the pickup bar)`;
        const hint = index === 0 && bar.ticks < full ? ' If the song starts with an upbeat, add "pickup": true.' : '';
        throw new Error(`${has}, expected ${inBeats(full)}${alternative}.${hint}`);
      }
      if (agreed && agreed.ticks !== bar.ticks) {
        throw new Error(
          `${has}, but the ${agreed.hand} hand has ${inBeats(agreed.ticks)} in the same bar. Both hands must be equally long.`,
        );
      }
      agreed = { hand, ticks: bar.ticks };
    }

    if (isPickup && !agreed) {
      throw new Error('The pickup bar (bar 1) needs notes or rests of a definite length in at least one hand, not R in both.');
    }
    barTicks.push(agreed ? agreed.ticks : full);
  }
  return barTicks;
}

/** The span within which short notes are beamed together: a beat, or a dotted beat in compound time. */
function beamWindowTicks(beats: number, beatType: number): number {
  if (beatType < 8) return WHOLE / 4;
  return (beats % 3 === 0 ? 3 : 2) * (WHOLE / beatType);
}

function assignBeams(bar: Bar, window: number): void {
  let group: NoteItem[] = [];
  const flush = (): void => {
    if (group.length > 1) writeBeams(group);
    group = [];
  };
  for (const item of bar.items) {
    if (item.kind === 'clef') continue;
    const beamable = item.kind === 'note' && item.length.beamLevel > 0;
    if (!beamable || (group.length && Math.floor(group[0].start / window) !== Math.floor(item.start / window))) flush();
    if (beamable) group.push(item as NoteItem);
  }
  flush();
}

function writeBeams(group: NoteItem[]): void {
  const maxLevel = Math.max(...group.map((note) => note.length.beamLevel));
  for (let level = 1; level <= maxLevel; level++) {
    const has = (i: number): boolean => i >= 0 && i < group.length && group[i].length.beamLevel >= level;
    group.forEach((note, i) => {
      if (!has(i)) return;
      const before = has(i - 1);
      const after = has(i + 1);
      note.beams[level - 1] =
        before && after ? 'continue' : after ? 'begin' : before ? 'end' : i === 0 ? 'forward hook' : 'backward hook';
    });
  }
}

/* ───────────────────────── MusicXML output ───────────────────────── */

const CLEF_XML: Record<Clef, string> = {
  treble: '<sign>G</sign><line>2</line>',
  bass: '<sign>F</sign><line>4</line>',
};

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function writeMusicXml(song: Compiled): string {
  const keyAlters: Record<string, number> = {};
  for (const step of SHARP_ORDER) keyAlters[step] = 0;
  for (let i = 0; i < Math.abs(song.fifths); i++) {
    if (song.fifths > 0) keyAlters[SHARP_ORDER[i]] = 1;
    else keyAlters[SHARP_ORDER[6 - i]] = -1;
  }

  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
    '<score-partwise version="4.0">',
    `  <work><work-title>${escapeXml(song.title)}</work-title></work>`,
  ];
  if (song.composer) {
    out.push(`  <identification><creator type="composer">${escapeXml(song.composer)}</creator></identification>`);
  }
  out.push(
    '  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>',
    '  <part id="P1">',
  );

  song.barTicks.forEach((ticks, index) => {
    const number = song.pickup ? index : index + 1;
    out.push(`    <measure number="${number}"${song.pickup && index === 0 ? ' implicit="yes"' : ''}>`);
    if (index === 0) {
      out.push(
        '      <attributes>',
        `        <divisions>${DIVISIONS}</divisions>`,
        `        <key><fifths>${song.fifths}</fifths><mode>${song.minor ? 'minor' : 'major'}</mode></key>`,
        `        <time><beats>${song.beats}</beats><beat-type>${song.beatType}</beat-type></time>`,
        '        <staves>2</staves>',
        `        <clef number="1">${CLEF_XML[song.hands.right.clef]}</clef>`,
        `        <clef number="2">${CLEF_XML[song.hands.left.clef]}</clef>`,
        '      </attributes>',
        '      <direction placement="above">',
        `        <direction-type><metronome><beat-unit>${BEAT_UNITS[song.beatType]}</beat-unit><per-minute>${song.tempo}</per-minute></metronome></direction-type>`,
        '        <staff>1</staff>',
        `        <sound tempo="${Number(((song.tempo * 4) / song.beatType).toFixed(3))}"/>`,
        '      </direction>',
      );
    }
    HANDS.forEach((hand, handIndex) => {
      if (handIndex === 1) out.push(`      <backup><duration>${ticks}</duration></backup>`);
      // Voice 5 for the lower staff follows the convention of notation programs (voices 1–4 belong to staff 1).
      writeBar(out, song.hands[hand].bars[index], handIndex + 1, handIndex === 0 ? 1 : 5, keyAlters);
    });
    if (index === song.barTicks.length - 1) {
      out.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
    }
    out.push('    </measure>');
  });

  out.push('  </part>', '</score-partwise>', '');
  return out.join('\n');
}

function writeBar(out: string[], bar: Bar, staff: number, voice: number, keyAlters: Record<string, number>): void {
  // Accidentals last until the end of the bar, for the same line/space of this staff only.
  const altered = new Map<string, number>();

  for (const item of bar.items) {
    if (item.kind === 'clef') {
      out.push(`      <attributes><clef number="${staff}">${CLEF_XML[item.clef]}</clef></attributes>`);
      continue;
    }
    if (item.kind === 'rest') {
      const type = item.length ? `<type>${item.length.type}</type>${'<dot/>'.repeat(item.dots)}` : '';
      out.push(
        `      <note><rest${item.length ? '' : ' measure="yes"'}/><duration>${item.ticks}</duration><voice>${voice}</voice>${type}<staff>${staff}</staff></note>`,
      );
      continue;
    }
    item.pitches.forEach((pitch, i) => {
      const line = pitch.step + pitch.octave;
      let accidental = '';
      // A note tied over from before keeps its accidental silently; it does not renew it for the rest of the bar.
      if (!pitch.tieStop) {
        if ((altered.get(line) ?? keyAlters[pitch.step]) !== pitch.alter) {
          accidental = `<accidental>${ACCIDENTALS[pitch.alter]}</accidental>`;
        }
        altered.set(line, pitch.alter);
      }
      const ties = (pitch.tieStop ? ['stop'] : []).concat(pitch.tieStart ? ['start'] : []);
      const notations =
        ties.map((type) => `<tied type="${type}"/>`).join('') +
        (pitch.finger ? `<technical><fingering>${pitch.finger}</fingering></technical>` : '');
      out.push(
        '      <note>' +
          (i > 0 ? '<chord/>' : '') +
          `<pitch><step>${pitch.step}</step>${pitch.alter ? `<alter>${pitch.alter}</alter>` : ''}<octave>${pitch.octave}</octave></pitch>` +
          `<duration>${item.ticks}</duration>` +
          ties.map((type) => `<tie type="${type}"/>`).join('') +
          `<voice>${voice}</voice><type>${item.length.type}</type>${'<dot/>'.repeat(item.dots)}` +
          accidental +
          `<staff>${staff}</staff>` +
          (i === 0 ? item.beams.map((beam, level) => `<beam number="${level + 1}">${beam}</beam>`).join('') : '') +
          (notations ? `<notations>${notations}</notations>` : '') +
          '</note>',
      );
    });
  }
}
