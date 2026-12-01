import type { NoteSource, NoteSourceEvents } from '../types';
import { Emitter } from '../util/emitter';

const DEFAULT_VELOCITY = 0.8;

/**
 * Note source for anything with real key-down/key-up events (MIDI keyboard,
 * on-screen keys, computer keyboard). Feed it with noteOn/noteOff.
 */
export class KeySource extends Emitter<NoteSourceEvents> implements NoteSource {
  private readonly down = new Set<number>();
  /** Notes of the current round, or null when nothing is expected. */
  private armed: ReadonlySet<number> | null = null;
  /** Armed notes struck since arm() and still held. */
  private readonly struck = new Set<number>();
  /** Held key → the armed note it was counted for (differs with `octaves`). */
  private readonly counted = new Map<number, number>();

  /** Also count a key an octave above or below an expected note (keyboards with fewer keys). */
  octaves = false;

  /**
   * Called for every new key press before it is matched. Whoever arms the source from here
   * (a session that starts with the player's first note) has that press count for the new round.
   */
  onBeforeNoteOn: (() => void) | null = null;

  constructor(readonly id: 'midi' | 'virtual') {
    super();
  }

  get active(): boolean {
    return true;
  }

  get held(): ReadonlySet<number> {
    return this.down;
  }

  arm(notes: number[] | null): void {
    this.struck.clear();
    this.counted.clear();
    this.armed = notes && notes.length > 0 ? new Set(notes) : null;
  }

  noteOn(midi: number, velocity: number = DEFAULT_VELOCITY): void {
    if (velocity <= 0) return this.noteOff(midi);
    // A second note-on without a note-off in between is key auto-repeat or a
    // duplicated message, not a new attack.
    if (this.down.has(midi)) return;
    this.onBeforeNoteOn?.();
    this.down.add(midi);
    const round = this.armed;
    this.emit('noteon', { midi, velocity: Math.min(1, velocity) });

    // Listeners may re-arm or disarm from inside any of these events; a strike
    // only counts for the round that was armed before it happened.
    if (!round || this.armed !== round || !this.down.has(midi)) return;
    const target = this.match(round, midi);
    if (target === null) {
      this.emit('wrong', { midi });
      return;
    }
    this.struck.add(target);
    this.counted.set(midi, target);
    this.emit('hit', { midi: target });
    if (this.armed === round && this.struck.size === round.size) {
      this.armed = null;
      this.struck.clear();
      this.counted.clear();
      this.emit('complete', {});
    }
  }

  noteOff(midi: number): void {
    if (!this.down.delete(midi)) return;
    const target = this.counted.get(midi);
    if (target !== undefined) {
      this.counted.delete(midi);
      this.struck.delete(target);
    }
    this.emit('noteoff', { midi });
  }

  /** The armed note a key counts for: itself, else (with `octaves`) one an octave away not yet struck. */
  private match(round: ReadonlySet<number>, midi: number): number | null {
    if (round.has(midi)) return midi;
    if (!this.octaves) return null;
    const near = [midi - 12, midi + 12].filter((m) => round.has(m));
    return near.find((m) => !this.struck.has(m)) ?? near[0] ?? null;
  }

  /** Releases every held key (device unplugged, window lost focus …) so no note stays stuck down. */
  releaseAll(): void {
    for (const midi of [...this.down]) this.noteOff(midi);
  }
}
