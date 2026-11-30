import { Midi } from '@tonejs/midi';
import type { Hand, Song, SongMeta } from '../types';
import { assembleSong, type StepDraft } from './assemble';

/** Onsets closer together than this are meant as one chord (played or exported slightly spread). */
const CHORD_WINDOW = 0.03;
const MIDDLE_C = 60;
const DEFAULT_BPM = 120;

/** Parses a Standard MIDI File. Throws an Error with a readable message when it is not one. */
export function readMidi(data: ArrayBuffer): Midi {
  try {
    return new Midi(data);
  } catch (error) {
    throw new Error(`This is not a readable MIDI file (${(error as Error).message}).`);
  }
}

/**
 * Converts a MIDI file to a Song without sheet music.
 *
 * Hands: with two or more tracks that have notes (drum tracks aside), the first is the right hand and
 * the second the left; any further track goes to the hand its average pitch suggests. A single track is
 * split at middle C (C4 and above → right).
 */
export function midiToSong(data: ArrayBuffer, meta: SongMeta): Song {
  const midi = readMidi(data);
  const tracks = midi.tracks.filter((track) => track.notes.length > 0 && !track.instrument.percussion);
  const measureAt = measureLocator(midi);

  const notes = tracks.flatMap((track, index) => {
    const average = track.notes.reduce((sum, note) => sum + note.midi, 0) / track.notes.length;
    const trackHand: Hand | null =
      tracks.length === 1 ? null : index === 0 ? 'R' : index === 1 ? 'L' : average >= MIDDLE_C ? 'R' : 'L';
    return track.notes
      .filter((note) => note.midi >= 21 && note.midi <= 108)
      .map((note) => ({
        midi: note.midi,
        hand: trackHand ?? (note.midi >= MIDDLE_C ? 'R' : 'L'),
        time: note.time,
        duration: Math.max(note.duration, 0.05),
        ticks: note.ticks,
      }));
  });
  notes.sort((a, b) => a.time - b.time || a.midi - b.midi);

  const drafts: StepDraft[] = [];
  let current: StepDraft | null = null;
  for (const note of notes) {
    if (!current || note.time - current.time > CHORD_WINDOW) {
      current = { time: note.time, measure: measureAt(note.ticks), notes: [] };
      drafts.push(current);
    }
    current.notes.push({
      midi: note.midi,
      hand: note.hand,
      start: current.time,
      duration: note.duration,
      measure: current.measure,
    });
  }

  const bpm = midi.header.tempos[0]?.bpm ?? DEFAULT_BPM;
  return assembleSong(meta, drafts, {
    bpm: Math.round(bpm * 100) / 100,
    measureCount: drafts.length ? drafts[drafts.length - 1].measure : 0,
    hasSheet: false,
  });
}

/**
 * Returns a function mapping a tick position to its 1-based measure number, following the file's
 * time-signature changes (4/4 until the first one). A change of time signature starts a new measure.
 */
function measureLocator(midi: Midi): (ticks: number) => number {
  const { ppq, timeSignatures } = midi.header;
  const changes = [{ ticks: 0, barTicks: ppq * 4, firstMeasure: 1 }];
  for (const event of [...timeSignatures].sort((a, b) => a.ticks - b.ticks)) {
    const [beats, beatType] = event.timeSignature;
    if (!(beats > 0 && beatType > 0)) continue;
    const previous = changes[changes.length - 1];
    const barTicks = (ppq * 4 * beats) / beatType;
    if (event.ticks <= previous.ticks) {
      previous.barTicks = barTicks;
    } else {
      const firstMeasure = previous.firstMeasure + Math.ceil((event.ticks - previous.ticks) / previous.barTicks);
      changes.push({ ticks: event.ticks, barTicks, firstMeasure });
    }
  }
  return (ticks) => {
    let change = changes[0];
    for (const candidate of changes) {
      if (candidate.ticks <= ticks) change = candidate;
    }
    return change.firstMeasure + Math.floor((ticks - change.ticks) / change.barTicks);
  };
}
