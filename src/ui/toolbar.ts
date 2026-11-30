import type { HandMode, LoopRange, PracticeMode, SessionState } from '../types';
import { clamp, h, setText } from './dom';
import { icon } from './icons';
import { segmented, type Segmented } from './segmented';

export interface ToolbarOptions {
  measureCount: number;
  /** Measure the player is currently in, used as the default loop start. */
  currentMeasure(): number;
  onToggle(): void;
  onRestart(): void;
  /** Move past the current step without playing it. */
  onSkip(): void;
  onMode(mode: PracticeMode): void;
  onHands(hands: HandMode): void;
  /** `commit` is false while the slider is being dragged. */
  onSpeed(speed: number, commit: boolean): void;
  onLoop(loop: LoopRange | null): void;
}

const SPEED_MIN = 50;
const SPEED_MAX = 125;
const SPEED_STEP = 5;
const DEFAULT_LOOP_LENGTH = 4;

/** Transport and practice controls. Stateless about the session: `update()` mirrors `SessionState`. */
export class Toolbar {
  readonly el: HTMLElement;

  private readonly playButton: HTMLButtonElement;
  private readonly playIcon = h('span', { class: 'btn__icon' });
  private readonly playLabel = h('span', { class: 'btn__label' });
  private readonly skipButton: HTMLButtonElement;
  private readonly speedGroup: HTMLElement;
  private readonly speedInput: HTMLInputElement;
  private readonly speedValue = h('output', { class: 'speed__value' });
  private readonly loopButton: HTMLButtonElement;
  private readonly loopFields: HTMLElement;
  private readonly loopFrom: HTMLInputElement;
  private readonly loopTo: HTMLInputElement;
  private readonly loopError = h('span', { class: 'loop__error', role: 'status' });
  private readonly mode: Segmented<PracticeMode>;
  private readonly hands: Segmented<HandMode>;

  private playing: boolean | null = null;
  private speedIdle: boolean | null = null;
  private loopOn = false;
  private loopTouched = false;

  constructor(private readonly opts: ToolbarOptions) {
    this.playButton = h(
      'button',
      { type: 'button', class: 'btn btn--primary btn--play', 'aria-keyshortcuts': 'Space', onClick: () => opts.onToggle() },
      this.playIcon,
      this.playLabel,
    );
    const restart = h(
      'button',
      { type: 'button', class: 'icon-btn icon-btn--outline', 'aria-label': 'Restart', title: 'Restart', onClick: () => opts.onRestart() },
      icon('restart'),
    );

    this.skipButton = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn icon-btn--outline',
        'aria-label': 'Skip this step',
        'aria-keyshortcuts': 'ArrowRight',
        title: 'Skip this step (→). ← goes back one step.',
        onClick: () => opts.onSkip(),
      },
      icon('skip'),
    );

    this.mode = segmented<PracticeMode>({
      label: 'Practice mode',
      value: 'wait',
      options: [
        { value: 'wait', label: 'Wait', title: 'Wait mode: the song waits until you play the right notes' },
        { value: 'listen', label: 'Listen', title: 'Listen mode: hear the song played for you' },
      ],
      onChange: (mode) => opts.onMode(mode),
    });
    this.hands = segmented<HandMode>({
      label: 'Hands',
      value: 'both',
      options: [
        { value: 'left', label: 'Left', title: 'Left hand only' },
        { value: 'both', label: 'Both', title: 'Both hands' },
        { value: 'right', label: 'Right', title: 'Right hand only' },
      ],
      onChange: (hands) => opts.onHands(hands),
    });
    this.hands.el.classList.add('segmented--hands');

    this.speedInput = h('input', {
      type: 'range',
      class: 'speed__range',
      min: SPEED_MIN,
      max: SPEED_MAX,
      step: SPEED_STEP,
      'aria-label': 'Listen speed in percent',
      onInput: () => this.emitSpeed(false),
      onChange: () => this.emitSpeed(true),
    });
    this.speedGroup = h(
      'label',
      { class: 'speed toolbar__speed' },
      icon('speed', 18),
      h('span', { class: 'speed__label' }, 'Listen speed'),
      this.speedInput,
      this.speedValue,
    );

    this.loopButton = h(
      'button',
      { type: 'button', class: 'btn btn--toggle', 'aria-pressed': 'false', onClick: () => this.toggleLoop() },
      icon('loop', 18),
      'Loop',
    );
    const measureInput = (label: string) =>
      h('input', {
        type: 'number',
        class: 'loop__input',
        inputmode: 'numeric',
        min: 1,
        max: opts.measureCount,
        step: 1,
        'aria-label': label,
        title: `${label} (1–${opts.measureCount})`,
        onInput: () => this.validateLoop(),
        onChange: () => this.commitLoop(),
        onFocus: (e: FocusEvent) => (e.target as HTMLInputElement).select(),
      });
    this.loopFrom = measureInput('Loop from measure');
    this.loopTo = measureInput('Loop to measure');
    this.loopFields = h(
      'span',
      { class: 'loop__fields', hidden: true },
      h('span', { class: 'loop__word' }, 'measures'),
      this.loopFrom,
      h('span', { 'aria-hidden': 'true' }, '–'),
      this.loopTo,
      this.loopError,
    );

    this.el = h(
      'div',
      { class: 'toolbar', role: 'toolbar', 'aria-label': 'Practice controls' },
      h('div', { class: 'toolbar__group' }, this.playButton, restart, this.skipButton),
      this.mode.el,
      this.hands.el,
      this.speedGroup,
      h('div', { class: 'toolbar__group toolbar__loop' }, this.loopButton, this.loopFields),
    );
  }

  update(state: SessionState): void {
    if (state.playing !== this.playing) {
      this.playing = state.playing;
      this.playIcon.replaceChildren(icon(state.playing ? 'pause' : 'play', 18));
      setText(this.playLabel, state.playing ? 'Pause' : 'Play');
      this.playButton.setAttribute('aria-label', state.playing ? 'Pause (Space)' : 'Play (Space)');
    }
    this.skipButton.disabled = state.finished;
    this.mode.set(state.mode);
    this.hands.set(state.hands);

    const percent = clamp(Math.round((state.speed * 100) / SPEED_STEP) * SPEED_STEP, SPEED_MIN, SPEED_MAX);
    if (document.activeElement !== this.speedInput) this.speedInput.value = String(percent);
    setText(this.speedValue, `${this.speedInput.value}%`);
    const idle = state.mode === 'wait';
    if (idle !== this.speedIdle) {
      this.speedIdle = idle;
      this.speedGroup.classList.toggle('is-idle', idle);
      this.speedGroup.title = idle ? 'Speed applies to Listen mode. In Wait mode the song follows your tempo.' : '';
    }

    this.renderLoop(state.loop);
  }

  /** Shows a progress state on Play while the piano samples load. */
  setBusy(busy: boolean): void {
    this.playButton.classList.toggle('is-busy', busy);
    this.playButton.setAttribute('aria-busy', String(busy));
  }

  private emitSpeed(commit: boolean): void {
    setText(this.speedValue, `${this.speedInput.value}%`);
    this.opts.onSpeed(Number(this.speedInput.value) / 100, commit);
  }

  private renderLoop(loop: LoopRange | null): void {
    const on = loop !== null;
    if (on !== this.loopOn) {
      this.loopOn = on;
      this.loopButton.setAttribute('aria-pressed', String(on));
      this.loopFields.hidden = !on;
    }
    if (!loop) return;
    const editing = document.activeElement === this.loopFrom || document.activeElement === this.loopTo;
    const shown = this.readLoop();
    if (!editing && (shown?.fromMeasure !== loop.fromMeasure || shown?.toMeasure !== loop.toMeasure)) {
      this.loopFrom.value = String(loop.fromMeasure);
      this.loopTo.value = String(loop.toMeasure);
      this.validateLoop();
    }
  }

  private toggleLoop(): void {
    if (this.loopOn) {
      this.opts.onLoop(null);
      return;
    }
    const count = this.opts.measureCount;
    if (!this.loopTouched || !this.readLoop()) {
      const from = clamp(this.opts.currentMeasure(), 1, count);
      this.loopFrom.value = String(from);
      this.loopTo.value = String(Math.min(from + DEFAULT_LOOP_LENGTH - 1, count));
    }
    this.opts.onLoop(this.readLoop());
  }

  private readLoop(): LoopRange | null {
    const from = this.loopFrom.valueAsNumber;
    const to = this.loopTo.valueAsNumber;
    const valid = Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to <= this.opts.measureCount && from <= to;
    return valid ? { fromMeasure: from, toMeasure: to } : null;
  }

  private validateLoop(): boolean {
    const count = this.opts.measureCount;
    const inRange = (n: number) => Number.isInteger(n) && n >= 1 && n <= count;
    const from = this.loopFrom.valueAsNumber;
    const to = this.loopTo.valueAsNumber;
    const fromOk = inRange(from);
    const toOk = inRange(to);
    const ordered = !fromOk || !toOk || from <= to;
    this.loopFrom.setAttribute('aria-invalid', String(!fromOk || !ordered));
    this.loopTo.setAttribute('aria-invalid', String(!toOk || !ordered));
    setText(
      this.loopError,
      !fromOk || !toOk ? `Use measures 1–${count}` : !ordered ? 'Start must come before end' : '',
    );
    return fromOk && toOk && ordered;
  }

  private commitLoop(): void {
    this.loopTouched = true;
    const loop = this.validateLoop() ? this.readLoop() : null;
    if (loop) this.opts.onLoop(loop);
  }
}
