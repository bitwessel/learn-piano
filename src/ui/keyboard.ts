import type { Hand, NoteEvent } from '../types';
import { COMPUTER_KEYS, semitonesForCode } from './computerKeys';
import { clamp, h, isEditable, prefersReducedMotion, setText } from './dom';
import { noteName } from './format';

export interface KeyboardHandlers {
  noteOn(midi: number, velocity: number): void;
  noteOff(midi: number): void;
}

/** Horizontal placement of one key, in CSS pixels relative to the left edge of the visible keyboard area. */
export interface KeyBox {
  midi: number;
  x: number;
  width: number;
  black: boolean;
}

interface Key {
  midi: number;
  black: boolean;
  /** Left edge and width in white-key units. */
  x: number;
  w: number;
  el: HTMLElement;
  name: HTMLElement;
  hand: HTMLElement;
}

const BLACK_WIDTH = 0.58;
const BLACK_HEIGHT = 0.63;
/** How far each black key sits off the gap between its white neighbours (white-key units), as on a real piano. */
const BLACK_SHIFT: Record<number, number> = { 1: -0.09, 3: 0.09, 6: -0.13, 8: 0, 10: 0.13 };
/** Matches the CSS fade; without motion the flash is a solid colour, so it has to clear sooner. */
const FLASH_MS = 480;
const FLASH_MS_REDUCED = 240;
const LOWEST = 21;
const HIGHEST = 108;

const isBlack = (midi: number) => midi % 12 in BLACK_SHIFT;

/** Pads a song's range to whole octaves (C…C), at least three, within the 88-key piano. */
export function fitRange(minMidi: number, maxMidi: number): [low: number, high: number] {
  let low = Math.floor(minMidi / 12) * 12;
  let high = Math.max(Math.ceil(maxMidi / 12) * 12, low + 12);
  let below = true;
  while (high - low < 36) {
    if ((below && low >= 36) || high + 12 > HIGHEST) low -= 12;
    else high += 12;
    below = !below;
  }
  return [Math.max(low, LOWEST), Math.min(high, HIGHEST)];
}

/**
 * The on-screen piano. Rendering is one element per key, built once per range;
 * everything that changes while playing is a class or text toggle on those elements.
 */
export class Keyboard {
  readonly el: HTMLElement;

  private readonly scroller = h('div', { class: 'kb__scroll' });
  private readonly track = h('div', { class: 'kb__track' });
  private readonly bar = h('div', { class: 'kb__bar', 'aria-hidden': 'true' });
  private readonly thumb = h('div', { class: 'kb__thumb' });

  private keys = new Map<number, Key>();
  private blackKeys: Key[] = [];
  private whiteKeys: Key[] = [];
  private low = 48;
  private high = 84;
  private baseC = 48;
  private trackWidth = 0;
  private viewWidth = 0;
  private laidOut = false;
  private boxes: Map<number, KeyBox> | null = null;

  private showNames = true;
  /** Keys that should be on screen; applied again when the layout changes. */
  private inView: number[] = [];
  private expected = new Map<number, Hand>();
  private heard = new Set<number>();
  private sounding = new Map<number, Hand>();
  private external = new Set<number>();
  private localCount = new Map<number, number>();
  private pointers = new Map<number, number | null>();
  private codes = new Map<string, number>();
  private flashTimers = new Map<number, number>();

  private readonly viewListeners = new Set<() => void>();
  private readonly resizeObserver: ResizeObserver;
  private readonly abort = new AbortController();

  constructor(private readonly handlers: KeyboardHandlers) {
    this.bar.append(this.thumb);
    this.scroller.append(this.track);
    this.el = h(
      'div',
      { class: 'kb', role: 'group', 'aria-label': 'Piano keyboard. Play with touch, mouse or your computer keyboard.' },
      this.bar,
      this.scroller,
    );

    const signal = this.abort.signal;
    this.track.addEventListener('pointerdown', this.onPointerDown, { signal });
    this.track.addEventListener('pointermove', this.onPointerMove, { signal });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      this.track.addEventListener(type, this.onPointerEnd, { signal });
    }
    this.track.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    this.scroller.addEventListener('scroll', this.onScroll, { signal, passive: true });
    this.scroller.addEventListener('wheel', this.onWheel, { signal, passive: false });
    this.bar.addEventListener('pointerdown', this.onBarPointer, { signal });
    this.bar.addEventListener('pointermove', this.onBarPointer, { signal });
    window.addEventListener('keydown', this.onKeyDown, { signal });
    window.addEventListener('keyup', this.onKeyUp, { signal });
    window.addEventListener('blur', this.releaseAll, { signal });

    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(this.scroller);
    this.setRange(60, 72);
  }

  /** Rebuilds the keys for a song range (`minMidi`/`maxMidi` of the song). */
  setRange(minMidi: number, maxMidi: number): void {
    this.releaseAll();
    [this.low, this.high] = fitRange(minMidi, maxMidi);
    // Anchor the computer-keyboard rows on the C at/below the song's lowest note, keeping both rows on the keyboard.
    const lowestC = Math.ceil(this.low / 12) * 12;
    this.baseC = clamp(Math.floor(minMidi / 12) * 12, lowestC, Math.max(lowestC, this.high - 24));

    const hints = new Map<number, string>();
    for (const [, semitones, label] of COMPUTER_KEYS) {
      if (!hints.has(this.baseC + semitones)) hints.set(this.baseC + semitones, label);
    }

    this.keys.clear();
    this.whiteKeys = [];
    this.blackKeys = [];
    for (let midi = this.low; midi <= this.high; midi++) {
      const black = isBlack(midi);
      const boundary = this.whiteKeys.length;
      const x = black ? boundary + BLACK_SHIFT[midi % 12] - BLACK_WIDTH / 2 : boundary;
      const name = h('span', { class: 'key__name' });
      const hand = h('span', { class: 'key__hand' });
      const el = h(
        'div',
        { class: `key ${black ? 'key--black' : 'key--white'}`, 'data-midi': midi, 'data-pc': midi % 12 },
        h('span', { class: 'key__hint' }, hints.get(midi) ?? ''),
        h('span', { class: 'key__label' }, name, hand),
      );
      const key: Key = { midi, black, x, w: black ? BLACK_WIDTH : 1, el, name, hand };
      this.keys.set(midi, key);
      (black ? this.blackKeys : this.whiteKeys).push(key);
    }
    const whites = this.whiteKeys.length;
    for (const key of this.keys.values()) {
      key.el.style.left = `${(key.x / whites) * 100}%`;
      key.el.style.width = `${(key.w / whites) * 100}%`;
    }
    this.track.replaceChildren(...this.whiteKeys.map((k) => k.el), ...this.blackKeys.map((k) => k.el));

    const expected = this.expected;
    this.expected = new Map();
    this.heard.clear();
    this.sounding.clear();
    this.external.clear();
    for (const key of this.keys.values()) this.renderLabel(key);
    for (const [midi, hand] of expected) this.markExpected(midi, hand);
    this.laidOut = false;
    this.layout();
    this.notifyView();
  }

  /** Highlights the keys to play next, labelled with note name and hand. */
  setExpected(notes: readonly NoteEvent[]): void {
    const next = new Map<number, Hand>();
    for (const note of notes) if (!next.has(note.midi)) next.set(note.midi, note.hand);
    for (const midi of this.expected.keys()) {
      if (next.get(midi) !== this.expected.get(midi)) this.unmarkExpected(midi);
    }
    for (const [midi, hand] of next) {
      if (!this.expected.has(midi)) this.markExpected(midi, hand);
    }
  }

  /** On a keyboard wider than the screen, scrolls so these notes are visible. */
  reveal(notes: readonly NoteEvent[]): void {
    this.inView = notes.map((note) => note.midi);
    this.scrollIntoView(!prefersReducedMotion());
  }

  setShowNames(show: boolean): void {
    if (show === this.showNames) return;
    this.showNames = show;
    for (const key of this.keys.values()) this.renderLabel(key);
  }

  /** Brief green/red feedback on a key. */
  flash(midi: number, kind: 'hit' | 'wrong'): void {
    const el = this.keys.get(midi)?.el;
    if (!el) return;
    el.classList.remove('is-hit', 'is-wrong');
    // Reading layout restarts the CSS animation when the same key flashes twice in a row.
    void el.offsetWidth;
    el.classList.add(kind === 'hit' ? 'is-hit' : 'is-wrong');
    window.clearTimeout(this.flashTimers.get(midi));
    this.flashTimers.set(
      midi,
      window.setTimeout(() => el.classList.remove('is-hit', 'is-wrong'), prefersReducedMotion() ? FLASH_MS_REDUCED : FLASH_MS),
    );
  }

  /** Notes the microphone currently hears (shown as a dot). */
  setHeard(notes: readonly number[]): void {
    const next = new Set(notes);
    for (const midi of this.heard) if (!next.has(midi)) this.keys.get(midi)?.el.classList.remove('is-heard');
    for (const midi of next) if (!this.heard.has(midi)) this.keys.get(midi)?.el.classList.add('is-heard');
    this.heard = next;
  }

  /** Pressed state for keys held on another device (MIDI keyboard). */
  setHeld(midi: number, down: boolean): void {
    if (down) this.external.add(midi);
    else this.external.delete(midi);
    this.renderDown(midi);
  }

  /** Listen mode: a note of the song starts/stops sounding. */
  setSounding(midi: number, hand: Hand, on: boolean): void {
    const key = this.keys.get(midi);
    if (!key) return;
    if (on) {
      this.sounding.set(midi, hand);
      key.el.dataset.sound = hand;
    } else {
      this.sounding.delete(midi);
      delete key.el.dataset.sound;
    }
    this.renderLabel(key);
  }

  clearSounding(): void {
    const keys = [...this.sounding.keys()].map((midi) => this.keys.get(midi));
    this.sounding.clear();
    for (const key of keys) {
      if (!key) continue;
      delete key.el.dataset.sound;
      this.renderLabel(key);
    }
  }

  /** Where a key is on screen, for views that align with the keyboard (falling notes). */
  keyBox(midi: number): KeyBox | null {
    return this.boxMap().get(midi) ?? null;
  }

  keyBoxes(): Iterable<KeyBox> {
    return this.boxMap().values();
  }

  /** Called whenever key positions change on screen (resize, horizontal scroll). */
  onViewChange(fn: () => void): () => void {
    this.viewListeners.add(fn);
    return () => this.viewListeners.delete(fn);
  }

  dispose(): void {
    this.releaseAll();
    this.abort.abort();
    this.resizeObserver.disconnect();
    this.flashTimers.forEach((timer) => window.clearTimeout(timer));
    this.viewListeners.clear();
  }

  /* ───────────── layout ───────────── */

  private layout(): void {
    const available = this.scroller.clientWidth;
    if (!available) return;
    const whites = this.whiteKeys.length;
    const comfortable = window.matchMedia('(pointer: coarse)').matches ? 30 : 24;
    const fitted = available / whites;
    // Slightly narrow keys beat having to scroll for the last one or two.
    const whiteWidth = fitted >= comfortable * 0.85 ? Math.min(fitted, 54) : comfortable;
    const width = Math.round(whiteWidth * whites);
    const changed = width !== this.trackWidth || available !== this.viewWidth;
    this.trackWidth = width;
    this.viewWidth = available;
    this.track.style.width = `${width}px`;
    this.el.style.setProperty('--white-w', `${whiteWidth}px`);
    this.el.classList.toggle('is-scrollable', width > available);
    this.el.classList.toggle('is-roomy', whiteWidth >= 30);
    if (!this.laidOut) {
      this.laidOut = true;
      if (!this.scrollIntoView(false)) this.centerOn(this.baseC + 12);
    }
    this.renderThumb();
    if (changed) this.notifyView();
  }

  /** Cached until the next resize/scroll so per-frame readers don't allocate. */
  private boxMap(): Map<number, KeyBox> {
    if (!this.boxes) {
      const unit = this.trackWidth / this.whiteKeys.length;
      const offset = this.trackWidth > this.viewWidth ? -this.scroller.scrollLeft : (this.viewWidth - this.trackWidth) / 2;
      this.boxes = new Map();
      for (const key of this.keys.values()) {
        this.boxes.set(key.midi, { midi: key.midi, x: offset + key.x * unit, width: key.w * unit, black: key.black });
      }
    }
    return this.boxes;
  }

  /** Scrolls so every key of `inView` is visible. Returns false when there is nothing to show. */
  private scrollIntoView(smooth: boolean): boolean {
    if (!this.inView.length || !this.trackWidth) return false;
    if (this.trackWidth <= this.viewWidth) return true;
    const unit = this.trackWidth / this.whiteKeys.length;
    let left = Infinity;
    let right = -Infinity;
    for (const midi of this.inView) {
      const key = this.keys.get(midi);
      if (!key) continue;
      left = Math.min(left, key.x * unit);
      right = Math.max(right, (key.x + key.w) * unit);
    }
    if (left === Infinity) return false;
    const margin = unit * 0.75;
    const view = this.scroller.scrollLeft;
    if (left - margin >= view && right + margin <= view + this.viewWidth) return true;
    // A chord wider than the screen can't fit: keep its lowest note visible.
    const target = right - left + 2 * margin > this.viewWidth ? left - margin : (left + right) / 2 - this.viewWidth / 2;
    this.scroller.scrollTo({ left: target, behavior: smooth ? 'smooth' : 'auto' });
    return true;
  }

  private centerOn(midi: number): void {
    const key = this.keys.get(clamp(midi, this.low, this.high));
    if (!key || this.trackWidth <= this.viewWidth) return;
    const unit = this.trackWidth / this.whiteKeys.length;
    this.scroller.scrollLeft = (key.x + key.w / 2) * unit - this.viewWidth / 2;
  }

  private renderThumb(): void {
    if (this.trackWidth <= this.viewWidth) return;
    const ratio = this.viewWidth / this.trackWidth;
    this.thumb.style.width = `${ratio * 100}%`;
    this.thumb.style.transform = `translateX(${(this.scroller.scrollLeft / this.viewWidth) * 100}%)`;
  }

  private notifyView(): void {
    this.boxes = null;
    this.viewListeners.forEach((fn) => fn());
  }

  private onScroll = (): void => {
    this.renderThumb();
    this.notifyView();
  };

  private onWheel = (e: WheelEvent): void => {
    if (this.trackWidth <= this.viewWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    e.preventDefault();
    this.scroller.scrollLeft += e.deltaY;
  };

  /** The slim bar above the keys scrolls the keyboard; the keys themselves are reserved for playing. */
  private onBarPointer = (e: PointerEvent): void => {
    if (e.type === 'pointerdown') this.bar.setPointerCapture(e.pointerId);
    else if (!this.bar.hasPointerCapture(e.pointerId)) return;
    const rect = this.bar.getBoundingClientRect();
    const center = ((e.clientX - rect.left) / rect.width) * this.trackWidth;
    this.scroller.scrollLeft = center - this.viewWidth / 2;
  };

  /* ───────────── key state ───────────── */

  private markExpected(midi: number, hand: Hand): void {
    this.expected.set(midi, hand);
    const key = this.keys.get(midi);
    if (!key) return;
    key.el.dataset.next = hand;
    this.renderLabel(key);
  }

  private unmarkExpected(midi: number): void {
    this.expected.delete(midi);
    const key = this.keys.get(midi);
    if (!key) return;
    delete key.el.dataset.next;
    this.renderLabel(key);
  }

  private renderLabel(key: Key): void {
    const hand = this.expected.get(key.midi) ?? this.sounding.get(key.midi);
    const named = this.showNames && (hand !== undefined || key.midi % 12 === 0);
    setText(key.name, named ? noteName(key.midi, !key.black) : '');
    setText(key.hand, hand ?? '');
  }

  private renderDown(midi: number): void {
    const down = this.external.has(midi) || (this.localCount.get(midi) ?? 0) > 0;
    this.keys.get(midi)?.el.classList.toggle('is-down', down);
  }

  private press(midi: number, velocity: number): void {
    const count = (this.localCount.get(midi) ?? 0) + 1;
    this.localCount.set(midi, count);
    if (count > 1) return;
    this.renderDown(midi);
    this.handlers.noteOn(midi, velocity);
  }

  private release(midi: number): void {
    const count = (this.localCount.get(midi) ?? 0) - 1;
    if (count > 0) {
      this.localCount.set(midi, count);
      return;
    }
    if (count < 0) return;
    this.localCount.delete(midi);
    this.renderDown(midi);
    this.handlers.noteOff(midi);
  }

  private releaseAll = (): void => {
    this.pointers.clear();
    this.codes.clear();
    for (const midi of [...this.localCount.keys()]) {
      this.localCount.set(midi, 1);
      this.release(midi);
    }
  };

  /* ───────────── pointer input (multi-touch, glissando) ───────────── */

  private hitTest(e: PointerEvent): { midi: number; velocity: number } | null {
    const rect = this.track.getBoundingClientRect();
    const whites = this.whiteKeys.length;
    const x = ((e.clientX - rect.left) / rect.width) * whites;
    const y = (e.clientY - rect.top) / rect.height;
    if (x < 0 || x >= whites || y < 0 || y > 1) return null;
    const black = y <= BLACK_HEIGHT ? this.blackKeys.find((k) => x >= k.x && x < k.x + k.w) : undefined;
    const key = black ?? this.whiteKeys[Math.floor(x)];
    // Like a real key: striking nearer the front edge plays louder.
    const depth = y / (key.black ? BLACK_HEIGHT : 1);
    return { midi: key.midi, velocity: 0.5 + 0.45 * clamp(depth, 0, 1) };
  }

  private movePointer(e: PointerEvent): void {
    const hit = this.hitTest(e);
    const previous = this.pointers.get(e.pointerId) ?? null;
    const midi = hit?.midi ?? null;
    if (midi === previous) return;
    this.pointers.set(e.pointerId, midi);
    if (previous !== null) this.release(previous);
    if (hit) this.press(hit.midi, hit.velocity);
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    this.track.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, null);
    this.movePointer(e);
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.pointers.has(e.pointerId)) this.movePointer(e);
  };

  private onPointerEnd = (e: PointerEvent): void => {
    const midi = this.pointers.get(e.pointerId);
    if (midi === undefined) return;
    this.pointers.delete(e.pointerId);
    if (midi !== null) this.release(midi);
  };

  /* ───────────── computer keyboard ───────────── */

  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
    const semitones = semitonesForCode(e.code);
    if (semitones === undefined) return;
    const midi = this.baseC + semitones;
    if (!this.keys.has(midi)) return;
    e.preventDefault();
    if (e.repeat || this.codes.has(e.code)) return;
    this.codes.set(e.code, midi);
    this.press(midi, 0.75);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const midi = this.codes.get(e.code);
    if (midi === undefined) return;
    this.codes.delete(e.code);
    this.release(midi);
  };
}
