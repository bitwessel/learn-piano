import { h } from './dom';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /** Longer description for assistive tech and tooltips. */
  title?: string;
}

export interface Segmented<T extends string> {
  el: HTMLElement;
  set(value: T): void;
}

/** A radio group rendered as a segmented control (arrow keys move the selection). */
export function segmented<T extends string>(opts: {
  label: string;
  options: SegmentedOption<T>[];
  value: T;
  onChange(value: T): void;
}): Segmented<T> {
  let current = opts.value;
  const buttons = opts.options.map((option) =>
    h(
      'button',
      {
        type: 'button',
        class: 'segmented__option',
        role: 'radio',
        title: option.title,
        'data-value': option.value,
        onClick: () => choose(option.value),
      },
      option.label,
    ),
  );
  const el = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': opts.label }, ...buttons);

  el.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const index = opts.options.findIndex((o) => o.value === current);
    const next = opts.options[(index + step + opts.options.length) % opts.options.length];
    choose(next.value);
    buttons[opts.options.indexOf(next)].focus();
  });

  function render(): void {
    buttons.forEach((button, i) => {
      const selected = opts.options[i].value === current;
      button.setAttribute('aria-checked', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
  }

  function choose(value: T): void {
    if (value === current) return;
    current = value;
    render();
    opts.onChange(value);
  }

  render();
  return {
    el,
    set(value) {
      if (value === current) return;
      current = value;
      render();
    },
  };
}
