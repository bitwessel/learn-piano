import type { Hand, HandMode, Song, Step } from '../types';
import { clamp, h, prefersReducedMotion } from './dom';
import type { Keyboard } from './keyboard';

interface RollNote {
  midi: number;
  hand: Hand;
  start: number;
  end: number;
  step: number;
}

interface Palette {
  R: string;
  L: string;
  lane: string;
  line: string;
  outline: string;
}

const EASE_MS = 180;
const MAX_DPR = 2;
/** Bar height that still fits the hand letter; the song's short notes are scaled to at least this. */
const LABELLED_BAR = 18;
/** Seconds of music on screen: enough to read ahead, not so much that notes turn into dots. */
const MIN_SECONDS_VISIBLE = 1.5;
const MAX_SECONDS_VISIBLE = 6;

const handSelected = (hand: Hand, mode: HandMode) => mode === 'both' || (mode === 'left') === (hand === 'L');

/**
 * Falling-notes view. Notes are bars that fall towards the keyboard and touch its top edge
 * when they must be played; horizontal positions come from the keyboard so both always line up.
 * Draws only when something changed, or every frame while the position is moving.
 */
export class Roll {
  readonly el: HTMLElement;

  private readonly canvas = h('canvas', { class: 'roll__canvas' });
  private readonly ctx = this.canvas.getContext('2d')!;
  private readonly resizeObserver: ResizeObserver;
  private readonly stopViewListener: () => void;
  private readonly themeQuery = window.matchMedia('(prefers-color-scheme: dark)');

  private notes: RollNote[] = [];
  private steps: Step[] = [];
  private duration = 0;
  private longest = 0;
  /** A typical short note of the song (20th percentile), in seconds. */
  private shortNote = 0.5;
  private hands: HandMode = 'both';
  private stepIndex = 0;

  private width = 0;
  private height = 0;
  private palette: Palette | null = null;
  private active = true;
  private frame = 0;

  /** Listen mode: time runs from an anchor; otherwise it eases from `fromTime` to `targetTime`. */
  private running = false;
  private speed = 1;
  private anchorTime = 0;
  private anchorAt = 0;
  private limitTime = 0;
  private fromTime = 0;
  private targetTime = 0;
  private easeEnd = 0;

  constructor(private readonly keyboard: Keyboard) {
    this.el = h(
      'div',
      { class: 'roll', role: 'img', 'aria-label': 'Falling notes: bars fall towards the keys you play next.' },
      this.canvas,
      h(
        'div',
        { class: 'roll__legend', 'aria-hidden': 'true' },
        h('span', { class: 'hand-tag', 'data-hand': 'L' }, h('b', null, 'L'), 'Left'),
        h('span', { class: 'hand-tag', 'data-hand': 'R' }, h('b', null, 'R'), 'Right'),
      ),
    );
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.el);
    this.stopViewListener = keyboard.onViewChange(() => this.invalidate());
    this.themeQuery.addEventListener('change', this.onThemeChange);
  }

  setSong(song: Song): void {
    this.steps = song.steps;
    this.duration = song.duration;
    this.notes = song.steps
      .flatMap((step) =>
        step.notes.map((n) => ({ midi: n.midi, hand: n.hand, start: n.start, end: n.start + n.duration, step: step.index })),
      )
      .sort((a, b) => a.start - b.start);
    const durations = this.notes.map((n) => n.end - n.start).sort((a, b) => a - b);
    this.longest = durations[durations.length - 1] ?? 0;
    this.shortNote = Math.max(durations[Math.floor(durations.length * 0.2)] ?? 0.5, 0.05);
    this.invalidate();
  }

  setHands(hands: HandMode): void {
    if (hands === this.hands) return;
    this.hands = hands;
    this.limitTime = this.nextStepTime();
    this.invalidate();
  }

  /** Moves the "now" line to a step: eased while waiting for the player, re-anchored while playing back. */
  setStep(step: Step, immediate = false): void {
    const now = performance.now();
    const shown = this.timeAt(now);
    this.stepIndex = step.index;
    this.limitTime = this.nextStepTime();
    if (this.running) {
      this.anchorTime = step.time;
      this.anchorAt = now;
    } else {
      this.fromTime = shown;
      this.targetTime = step.time;
      this.easeEnd = immediate || prefersReducedMotion() ? now : now + EASE_MS;
    }
    this.invalidate();
  }

  /** `running` = listen-mode playback is advancing in real time at `speed`. */
  setTransport(running: boolean, speed: number): void {
    if (running === this.running && speed === this.speed) return;
    const now = performance.now();
    const shown = this.timeAt(now);
    this.running = running;
    this.speed = speed;
    if (running) {
      this.anchorTime = shown;
      this.anchorAt = now;
    } else {
      this.fromTime = this.targetTime = shown;
      this.easeEnd = now;
    }
    this.invalidate();
  }

  /** Pauses drawing while another view covers the roll. */
  setActive(active: boolean): void {
    this.active = active;
    if (active) this.invalidate();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.stopViewListener();
    this.themeQuery.removeEventListener('change', this.onThemeChange);
  }

  private onThemeChange = (): void => {
    this.palette = null;
    this.invalidate();
  };

  /** In playback the display must not run past the next step before the engine reports it. */
  private nextStepTime(): number {
    for (let i = this.stepIndex + 1; i < this.steps.length; i++) {
      if (this.steps[i].notes.some((n) => handSelected(n.hand, this.hands))) return this.steps[i].time;
    }
    return this.duration;
  }

  private timeAt(now: number): number {
    if (this.running) {
      return Math.min(this.anchorTime + ((now - this.anchorAt) / 1000) * this.speed, this.limitTime);
    }
    if (now >= this.easeEnd) return this.targetTime;
    const progress = 1 - (this.easeEnd - now) / EASE_MS;
    return this.fromTime + (this.targetTime - this.fromTime) * (1 - (1 - progress) ** 3);
  }

  private invalidate(): void {
    if (!this.frame && this.active) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number): void => {
    this.frame = 0;
    this.draw(now);
    if (this.running ? this.timeAt(now) < this.limitTime : now < this.easeEnd) this.invalidate();
  };

  private resize(): void {
    const width = this.el.clientWidth;
    const height = this.el.clientHeight;
    if (!width || !height || (width === this.width && height === this.height)) return;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Resizing clears the canvas, so repaint in the same frame instead of flashing empty.
    this.draw(performance.now());
  }

  private readPalette(): Palette {
    const css = getComputedStyle(this.el);
    const read = (name: string) => css.getPropertyValue(name).trim();
    return {
      R: read('--right-key'),
      L: read('--left-key'),
      lane: read('--roll-lane'),
      line: read('--roll-line'),
      outline: read('--text'),
    };
  }

  private draw(now: number): void {
    const { ctx, width, height } = this;
    if (!width || !height) return;
    const palette = (this.palette ??= this.readPalette());
    const time = this.timeAt(now);
    const pxPerSecond = clamp(LABELLED_BAR / this.shortNote, height / MAX_SECONDS_VISIBLE, height / MIN_SECONDS_VISIBLE);

    ctx.clearRect(0, 0, width, height);

    for (const box of this.keyboard.keyBoxes()) {
      if (box.black) {
        ctx.fillStyle = palette.lane;
        ctx.fillRect(box.x, 0, box.width, height);
      } else if (box.midi % 12 === 0) {
        ctx.fillStyle = palette.line;
        ctx.fillRect(Math.round(box.x) - 0.5, 0, 1, height);
      }
    }

    ctx.font = '700 10px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const horizon = time + height / pxPerSecond;
    for (let i = this.firstVisible(time); i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.start >= horizon) break;
      if (note.end <= time) continue;
      const box = this.keyboard.keyBox(note.midi);
      if (!box || box.x + box.width < 0 || box.x > width) continue;

      const inset = box.black ? 0 : Math.min(3, box.width * 0.12);
      const x = box.x + inset;
      const w = box.width - 2 * inset;
      const bottom = height - (note.start - time) * pxPerSecond;
      const barHeight = Math.max((note.end - note.start) * pxPerSecond - 2, 6);
      const top = bottom - barHeight;
      const selected = handSelected(note.hand, this.hands);
      const current = selected && note.step === this.stepIndex;

      ctx.globalAlpha = !selected ? 0.22 : current ? 1 : 0.78;
      ctx.fillStyle = palette[note.hand];
      ctx.beginPath();
      ctx.roundRect(x, top, w, barHeight, Math.min(5, w / 2, barHeight / 2));
      ctx.fill();
      if (current) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = palette.outline;
        ctx.stroke();
      }
      // Hands are never told apart by colour alone: each bar carries its letter where it fits.
      const visibleBottom = Math.min(bottom, height);
      if (selected && visibleBottom - top >= LABELLED_BAR - 3 && w >= 10) {
        ctx.fillStyle = '#fff';
        ctx.fillText(note.hand, x + w / 2, visibleBottom - 5);
      }
    }
    ctx.globalAlpha = 1;
  }

  /** Index of the first note that can still be on screen at `time` (notes are sorted by start). */
  private firstVisible(time: number): number {
    const from = time - this.longest;
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].start < from) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
