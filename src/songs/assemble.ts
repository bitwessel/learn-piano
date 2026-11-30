import type { NoteEvent, Song, SongMeta, Step } from '../types';

/** The notes that start together, as the sheet walker and the MIDI reader collect them. */
export interface StepDraft {
  time: number;
  measure: number;
  notes: NoteEvent[];
  cursorIndex?: number;
}

/**
 * Turns collected steps into a Song: drops empty steps, removes doubled keys
 * (the same key twice in one hand, e.g. two voices meeting on a unison) and derives the totals.
 */
export function assembleSong(
  meta: SongMeta,
  drafts: StepDraft[],
  info: { bpm: number; measureCount: number; hasSheet: boolean },
): Song {
  const steps: Step[] = [];
  let duration = 0;
  let minMidi = Infinity;
  let maxMidi = -Infinity;

  for (const draft of drafts) {
    const unique = new Map<string, NoteEvent>();
    for (const note of draft.notes) {
      const key = `${note.hand}${note.midi}`;
      const known = unique.get(key);
      if (!known || note.duration > known.duration) unique.set(key, note);
    }
    if (unique.size === 0) continue;
    const notes = [...unique.values()].sort((a, b) => a.midi - b.midi);
    for (const note of notes) {
      duration = Math.max(duration, note.start + note.duration);
      minMidi = Math.min(minMidi, note.midi);
      maxMidi = Math.max(maxMidi, note.midi);
    }
    const step: Step = { index: steps.length, time: draft.time, measure: draft.measure, notes };
    if (draft.cursorIndex !== undefined) step.cursorIndex = draft.cursorIndex;
    steps.push(step);
  }

  if (steps.length === 0) throw new Error(`"${meta.title}" contains no notes to play.`);

  const song: Song = {
    id: meta.id,
    title: meta.title,
    bpm: info.bpm,
    duration,
    measureCount: Math.max(info.measureCount, steps[steps.length - 1].measure),
    steps,
    hasSheet: info.hasSheet,
    minMidi,
    maxMidi,
  };
  if (meta.composer) song.composer = meta.composer;
  return song;
}
