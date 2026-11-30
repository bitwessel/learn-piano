import { clamp, h, setText } from './dom';
import { formatClock, formatPercent } from './format';

export interface ProgressView {
  /** 0-based current step. */
  stepIndex: number;
  stepCount: number;
  measure: number;
  measureCount: number;
  finished: boolean;
  /** null → not measurable (yet). */
  accuracy: number | null;
  elapsed: number;
}

/** Seekable song position plus the live numbers of the current run. */
export class Progress {
  readonly el: HTMLElement;

  private readonly bar: HTMLElement;
  private readonly fill = h('div', { class: 'progress__fill' });
  private readonly loop = h('div', { class: 'progress__loop', hidden: true });
  private readonly step = h('b');
  private readonly measure = h('b');
  private readonly accuracy = h('b');
  private readonly time = h('b');
  private stepCount = 1;
  private stepIndex = 0;

  constructor(private readonly onSeek: (stepIndex: number) => void) {
    this.bar = h(
      'div',
      {
        class: 'progress__bar',
        role: 'slider',
        tabindex: 0,
        'aria-label': 'Position in song',
        'aria-valuemin': 1,
        onPointerdown: (e: PointerEvent) => {
          this.bar.setPointerCapture(e.pointerId);
          this.seekTo(e);
        },
        onPointermove: (e: PointerEvent) => {
          if (this.bar.hasPointerCapture(e.pointerId)) this.seekTo(e);
        },
        onKeydown: (e: KeyboardEvent) => this.onKey(e),
      },
      h('div', { class: 'progress__track' }, this.loop, this.fill),
    );
    const stat = (label: string, value: HTMLElement, extra = '') =>
      h('span', { class: `stat ${extra}` }, h('span', { class: 'stat__label' }, label), value);
    this.el = h(
      'div',
      { class: 'progress' },
      this.bar,
      h(
        'div',
        { class: 'stats' },
        stat('Step', this.step),
        stat('Measure', this.measure, 'stat--wide'),
        stat('Accuracy', this.accuracy),
        stat('Time', this.time),
      ),
    );
  }

  update(view: ProgressView): void {
    this.stepCount = view.stepCount;
    this.stepIndex = view.stepIndex;
    const position = Math.min(view.stepIndex + 1, view.stepCount);
    const fraction = view.finished ? 1 : view.stepCount > 1 ? view.stepIndex / (view.stepCount - 1) : 0;
    this.fill.style.transform = `scaleX(${fraction})`;
    this.bar.setAttribute('aria-valuemax', String(view.stepCount));
    this.bar.setAttribute('aria-valuenow', String(position));
    this.bar.setAttribute('aria-valuetext', `Step ${position} of ${view.stepCount}, measure ${view.measure}`);
    setText(this.step, `${position}/${view.stepCount}`);
    setText(this.measure, `${view.measure}/${view.measureCount}`);
    setText(this.accuracy, view.accuracy === null ? '–' : formatPercent(view.accuracy));
    setText(this.time, formatClock(view.elapsed));
  }

  /** Marks the looped part of the song; step indices are inclusive. */
  setLoop(range: { first: number; last: number } | null): void {
    this.loop.hidden = range === null;
    if (!range) return;
    const span = Math.max(1, this.stepCount - 1);
    const from = range.first / span;
    const to = range.last / span;
    this.loop.style.left = `${from * 100}%`;
    this.loop.style.width = `${Math.max(to - from, 0.01) * 100}%`;
  }

  private seekTo(e: PointerEvent): void {
    const rect = this.bar.getBoundingClientRect();
    const fraction = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const index = Math.round(fraction * (this.stepCount - 1));
    if (index !== this.stepIndex) this.onSeek(index);
  }

  private onKey(e: KeyboardEvent): void {
    const last = this.stepCount - 1;
    const targets: Record<string, number> = {
      ArrowLeft: this.stepIndex - 1,
      ArrowDown: this.stepIndex - 1,
      ArrowRight: this.stepIndex + 1,
      ArrowUp: this.stepIndex + 1,
      PageDown: this.stepIndex - 10,
      PageUp: this.stepIndex + 10,
      Home: 0,
      End: last,
    };
    if (!(e.key in targets)) return;
    e.preventDefault();
    this.onSeek(clamp(targets[e.key], 0, last));
  }
}
