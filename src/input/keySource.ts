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
    if (!round.has(midi)) {
      this.emit('wrong', { midi });
      return;
    }
    this.struck.add(midi);
    this.emit('hit', { midi });
    if (this.armed === round && this.struck.size === round.size) {
      this.armed = null;
      this.struck.clear();
      this.emit('complete', {});
    }
  }

  noteOff(midi: number): void {
    if (!this.down.delete(midi)) return;
    this.struck.delete(midi);
    this.emit('noteoff', { midi });
  }

  /** Releases every held key (device unplugged, window lost focus …) so no note stays stuck down. */
  releaseAll(): void {
    for (const midi of [...this.down]) this.noteOff(midi);
  }
}
