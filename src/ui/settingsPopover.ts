import type { MicSensitivity, Settings } from '../types';
import { h } from './dom';
import { icon } from './icons';
import { segmented } from './segmented';

export interface SettingsPopoverOptions {
  settings: Pick<Settings, 'sheetLayout' | 'showNoteNames' | 'midiSound' | 'octaveTolerance' | 'micSensitivity'>;
  /** Hide the layout choice for songs without notation. */
  hasSheet: boolean;
  onSheetLayout(layout: Settings['sheetLayout']): void;
  onShowNoteNames(show: boolean): void;
  onMidiSound(on: boolean): void;
  onOctaveTolerance(on: boolean): void;
  onMicSensitivity(level: MicSensitivity): void;
  onResetProgress(): void;
}

/** Gear button with a small non-modal panel; closes on Escape, outside click or focus leaving. */
export class SettingsPopover {
  readonly el: HTMLElement;

  private readonly button: HTMLButtonElement;
  private readonly panel: HTMLElement;
  private readonly abort = new AbortController();

  constructor(opts: SettingsPopoverOptions) {
    this.button = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        'aria-label': 'Settings',
        title: 'Settings',
        'aria-haspopup': 'dialog',
        'aria-expanded': 'false',
        onClick: () => this.toggle(),
      },
      icon('settings'),
    );

    const layout = segmented<Settings['sheetLayout']>({
      label: 'Sheet layout',
      value: opts.settings.sheetLayout,
      options: [
        { value: 'horizontal', label: 'Continuous line' },
        { value: 'wrapped', label: 'Wrapped' },
      ],
      onChange: opts.onSheetLayout,
    });

    const sensitivity = segmented<MicSensitivity>({
      label: 'Microphone sensitivity',
      value: opts.settings.micSensitivity,
      options: [
        { value: 'normal', label: 'Normal', title: 'Fewest mistakes heard as right notes' },
        { value: 'high', label: 'High', title: 'Hears chords, repeated and soft notes more readily; best for phones and digital keyboards' },
        { value: 'very-high', label: 'Very high', title: 'Hears the most; may now and then accept a note you did not play' },
      ],
      onChange: opts.onMicSensitivity,
    });

    const toggle = (label: string, hint: string, checked: boolean, onChange: (on: boolean) => void) => {
      const input = h('input', {
        type: 'checkbox',
        class: 'switch__input',
        role: 'switch',
        checked,
        onChange: () => onChange(input.checked),
      });
      return h(
        'label',
        { class: 'switch' },
        h('span', { class: 'switch__text' }, h('span', null, label), h('small', null, hint)),
        input,
        h('span', { class: 'switch__track', 'aria-hidden': 'true' }),
      );
    };

    const reset = h('div', { class: 'popover__row' });
    const renderReset = (stage: 'idle' | 'confirm' | 'done') => {
      if (stage === 'confirm') {
        const confirm = h(
          'button',
          {
            type: 'button',
            class: 'btn btn--danger btn--small',
            onClick: () => {
              opts.onResetProgress();
              renderReset('done');
            },
          },
          'Reset',
        );
        reset.replaceChildren(
          h('span', { class: 'popover__question' }, 'Reset progress for this song?'),
          h('span', { class: 'popover__actions' }, confirm, h('button', { type: 'button', class: 'btn btn--small', onClick: () => renderReset('idle') }, 'Cancel')),
        );
        confirm.focus();
        return;
      }
      const button = h(
        'button',
        { type: 'button', class: 'btn btn--small', disabled: stage === 'done', onClick: () => renderReset('confirm') },
        stage === 'done' ? 'Progress reset' : 'Reset progress for this song',
      );
      reset.replaceChildren(button);
    };
    renderReset('idle');

    this.panel = h(
      'div',
      { class: 'popover', role: 'dialog', 'aria-label': 'Settings', hidden: true },
      opts.hasSheet
        ? h('div', { class: 'popover__field' }, h('span', { class: 'popover__label' }, 'Sheet layout'), layout.el)
        : null,
      toggle('Note names on keys', 'Show C4, D4 … on the keyboard', opts.settings.showNoteNames, opts.onShowNoteNames),
      toggle(
        'Octave higher or lower is fine',
        'Count a note played an octave up or down as right — for keyboards with fewer keys',
        opts.settings.octaveTolerance,
        opts.onOctaveTolerance,
      ),
      h(
        'div',
        { class: 'popover__field' },
        h('span', { class: 'popover__label' }, 'Microphone sensitivity'),
        sensitivity.el,
        h('small', { class: 'popover__hint' }, 'Phone or digital keyboard? Try High. Turn up if played notes are missed; down if wrong notes are accepted.'),
      ),
      toggle('Sound for MIDI input', 'Play the built-in piano for your MIDI keyboard', opts.settings.midiSound, opts.onMidiSound),
      reset,
    );
    this.el = h('div', { class: 'popover-anchor' }, this.button, this.panel);

    const { signal } = this.abort;
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!this.panel.hidden && !this.el.contains(e.target as Node)) this.close(false);
      },
      { signal, capture: true },
    );
    this.el.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape' || this.panel.hidden) return;
        e.stopPropagation();
        this.close(true);
      },
      { signal },
    );
    this.el.addEventListener(
      'focusout',
      (e) => {
        const next = e.relatedTarget as Node | null;
        if (next && !this.el.contains(next)) this.close(false);
      },
      { signal },
    );
  }

  dispose(): void {
    this.abort.abort();
  }

  private toggle(): void {
    if (this.panel.hidden) this.open();
    else this.close(true);
  }

  private open(): void {
    this.panel.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    this.panel.querySelector<HTMLElement>('[role="radio"][aria-checked="true"], input, button')?.focus();
  }

  private close(restoreFocus: boolean): void {
    this.panel.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.button.focus();
  }
}
