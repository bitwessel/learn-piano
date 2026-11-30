import type { RunSummary } from '../types';
import { h } from './dom';
import { formatClock, formatPercent } from './format';
import { icon } from './icons';

/**
 * Small floating cards over the stage (hint, resume offer, result, errors).
 * They float so that showing or dismissing one never shifts the layout while playing.
 */
export class Overlays {
  readonly el = h('div', { class: 'overlays' });
  private readonly cards = new Map<string, HTMLElement>();
  private readonly timers = new Map<string, number>();

  /** Shows (or replaces) the card with this key; `autoHideMs` removes it again after a while. */
  show(key: string, card: HTMLElement, autoHideMs?: number): void {
    this.remove(key);
    this.cards.set(key, card);
    this.el.append(card);
    if (autoHideMs) this.timers.set(key, window.setTimeout(() => this.remove(key), autoHideMs));
  }

  has(key: string): boolean {
    return this.cards.has(key);
  }

  remove(key: string): void {
    window.clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.cards.get(key)?.remove();
    this.cards.delete(key);
  }

  dispose(): void {
    this.timers.forEach((timer) => window.clearTimeout(timer));
  }
}

function closeButton(label: string, onClick: () => void): HTMLElement {
  return h('button', { type: 'button', class: 'icon-btn icon-btn--small', 'aria-label': label, onClick }, icon('close', 16));
}

export function hintCard(onDismiss: () => void): HTMLElement {
  return h(
    'section',
    { class: 'card card--hint', 'aria-label': 'How it works' },
    h(
      'p',
      { class: 'card__text' },
      h('strong', null, 'Play along on your own piano. '),
      'Turn on the microphone or connect a MIDI keyboard and play the highlighted keys. ' +
        'The song waits for the right notes.',
    ),
    h('button', { type: 'button', class: 'btn btn--small', onClick: onDismiss }, 'Got it'),
  );
}

export function resumeCard(measure: number, onResume: () => void, onDismiss: () => void): HTMLElement {
  return h(
    'section',
    { class: 'card card--row', 'aria-label': 'Resume' },
    h('p', { class: 'card__text' }, 'Continue where you stopped ', h('span', { class: 'muted' }, `(measure ${measure})`), '?'),
    h('button', { type: 'button', class: 'btn btn--primary btn--small', onClick: onResume }, 'Resume'),
    closeButton('Dismiss', onDismiss),
  );
}

/** Wait mode without microphone or MIDI keyboard: nothing can hear the player's piano. */
export function inputCard(opts: { mic: boolean; midi: boolean; onMic(): void; onDismiss(): void }): HTMLElement {
  const how =
    opts.mic && opts.midi
      ? 'Turn on the microphone or connect a MIDI keyboard, or play the keys below.'
      : opts.mic
        ? 'Turn on the microphone (this browser has no MIDI support), or play the keys below.'
        : opts.midi
          ? 'Connect a MIDI keyboard (the microphone is not available on this page), or play the keys below.'
          : 'This browser offers neither a microphone nor MIDI here. You can still play the keys below.';
  return h(
    'section',
    { class: 'card card--input', role: 'status', 'aria-label': 'Piano input' },
    h('p', { class: 'card__text' }, h('strong', null, 'The app cannot hear your piano yet. '), h('span', { class: 'card__more' }, how)),
    opts.mic ? h('button', { type: 'button', class: 'btn btn--primary btn--small', onClick: opts.onMic }, 'Turn on microphone') : null,
    closeButton('Dismiss', opts.onDismiss),
  );
}

/** The microphone hears playing, but the current step is not getting recognised. */
export function stuckCard(onSkip: () => void): HTMLElement {
  return h(
    'section',
    { class: 'card card--row', role: 'status', 'aria-label': 'Note not recognised' },
    h('p', { class: 'card__text' }, h('strong', null, 'Not recognised? '), 'Strike the highlighted keys again, or skip this step.'),
    h('button', { type: 'button', class: 'btn btn--small', title: 'Skip this step (→)', onClick: onSkip }, 'Skip'),
  );
}

export function noticeCard(message: string, onDismiss: () => void): HTMLElement {
  return h(
    'section',
    { class: 'card card--error', role: 'alert' },
    icon('alert', 18),
    h('p', { class: 'card__text' }, message),
    closeButton('Dismiss', onDismiss),
  );
}

function resultFacts(summary: RunSummary): string {
  const steps = `${summary.steps} ${summary.steps === 1 ? 'step' : 'steps'}`;
  return `${formatClock(summary.seconds)} · ${steps}`;
}

function resultTitle(summary: RunSummary): string {
  if (summary.mode === 'listen') return 'Playback finished';
  if (!summary.completed) return 'End of the song';
  return summary.accuracy === null ? 'Completed' : `${formatPercent(summary.accuracy)} accuracy`;
}

/** Shown when a run reaches the end of the song. */
export function resultCard(summary: RunSummary, onAgain: () => void, onDismiss: () => void): HTMLElement {
  return h(
    'section',
    { class: 'card card--result', role: 'status', 'aria-label': 'Result' },
    h('span', { class: 'card__badge', 'aria-hidden': 'true' }, icon('check', 18)),
    h(
      'div',
      { class: 'card__text' },
      h('strong', { class: 'card__title' }, resultTitle(summary)),
      h('span', { class: 'muted' }, resultFacts(summary)),
    ),
    h('button', { type: 'button', class: 'btn btn--primary btn--small', onClick: onAgain }, 'Again'),
    h('a', { class: 'btn btn--small', href: '#/' }, 'Back to library'),
    closeButton('Dismiss', onDismiss),
  );
}

/** Compact, self-dismissing variant for each pass of a loop (practice simply continues). */
export function loopPassCard(summary: RunSummary): HTMLElement {
  return h(
    'section',
    { class: 'card card--result card--compact', role: 'status' },
    h('span', { class: 'card__badge', 'aria-hidden': 'true' }, icon('loop', 16)),
    h(
      'div',
      { class: 'card__text' },
      h('strong', { class: 'card__title' }, summary.accuracy === null ? 'Loop completed' : `Loop: ${formatPercent(summary.accuracy)} accuracy`),
      h('span', { class: 'muted' }, formatClock(summary.seconds)),
    ),
  );
}
