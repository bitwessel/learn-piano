import { clamp, h, setText } from './dom';
import { icon, type IconName } from './icons';

export type MicState = 'off' | 'pending' | 'on' | 'unsupported';
export type MidiState = 'idle' | 'pending' | 'connected' | 'none' | 'unsupported' | 'unavailable';

const MIC_TEXT: Record<MicState, { label: string; title: string; icon: IconName }> = {
  off: { label: 'Mic off', title: 'Turn on the microphone to play on your own piano', icon: 'micOff' },
  pending: { label: 'Starting…', title: 'Waiting for microphone access', icon: 'mic' },
  on: { label: 'Listening', title: 'Microphone is listening. Click to turn it off', icon: 'mic' },
  unsupported: { label: 'No mic', title: 'This browser cannot use a microphone here', icon: 'micOff' },
};

const MIDI_TEXT: Record<Exclude<MidiState, 'connected'>, { label: string; title: string }> = {
  idle: { label: 'Connect MIDI', title: 'Use a MIDI keyboard: click and allow MIDI devices for this site' },
  pending: { label: 'MIDI…', title: 'Looking for MIDI devices' },
  none: { label: 'No MIDI device', title: 'Plug in a MIDI keyboard to play with it' },
  unsupported: {
    label: 'No MIDI support',
    title: 'This browser cannot use MIDI keyboards (Safari and all iPhone/iPad browsers cannot). Use the microphone instead.',
  },
  unavailable: { label: 'MIDI blocked', title: 'MIDI access was not granted. Click to try again' },
};

/** Input status in the top bar: microphone toggle with level meter, and the MIDI device. */
export class StatusChips {
  readonly el: HTMLElement;

  private readonly mic: HTMLButtonElement;
  private readonly micIcon = h('span', { class: 'chip__icon' });
  private readonly micLabel = h('span', { class: 'chip__label' });
  private readonly meterFill = h('span', { class: 'meter-mini__fill' });
  private readonly midi: HTMLButtonElement;
  private readonly midiLabel = h('span', { class: 'chip__label' });
  private micState: MicState | null = null;
  private level = 0;

  constructor(handlers: { onMicToggle(): void; onMidiConnect(): void }) {
    this.mic = h(
      'button',
      { type: 'button', class: 'chip chip--mic', onClick: () => handlers.onMicToggle() },
      this.micIcon,
      this.micLabel,
      h('span', { class: 'meter-mini', 'aria-hidden': 'true' }, this.meterFill),
    );
    this.midi = h(
      'button',
      { type: 'button', class: 'chip chip--midi', onClick: () => handlers.onMidiConnect() },
      h('span', { class: 'chip__icon' }, icon('midi', 18)),
      this.midiLabel,
    );
    // MIDI first: its label changes on its own (hot-plug), and in this right-aligned group that
    // only moves what sits to its left, so no button ever slides away from under the pointer.
    this.el = h('div', { class: 'chips' }, this.midi, this.mic);
    this.setMic('off');
    this.setMidi('pending');
  }

  setMic(state: MicState): void {
    if (state === this.micState) return;
    this.micState = state;
    const text = MIC_TEXT[state];
    this.mic.dataset.state = state;
    this.mic.disabled = state === 'unsupported';
    this.mic.title = text.title;
    this.mic.setAttribute('aria-pressed', String(state === 'on'));
    this.mic.setAttribute('aria-label', `Microphone: ${text.label}`);
    this.micIcon.replaceChildren(icon(text.icon, 18));
    setText(this.micLabel, text.label);
    if (state !== 'on') this.setMicLevel(0);
  }

  /** 0..1, called ~15×/s; only a transform changes. */
  setMicLevel(level: number): void {
    const next = clamp(level, 0, 1);
    if (Math.abs(next - this.level) < 0.01) return;
    this.level = next;
    this.meterFill.style.transform = `scaleX(${next})`;
  }

  setMidi(state: MidiState, deviceNames: string[] = []): void {
    const text =
      state === 'connected'
        ? { label: deviceNames.join(', ') || 'MIDI connected', title: `MIDI: ${deviceNames.join(', ')}` }
        : MIDI_TEXT[state];
    this.midi.dataset.state = state;
    // Asking for access (again) is the only thing to click for; otherwise the chip is purely informative.
    this.midi.disabled = state !== 'idle' && state !== 'unavailable';
    this.midi.title = text.title;
    this.midi.setAttribute('aria-label', state === 'connected' ? `MIDI device: ${text.label}` : text.label);
    setText(this.midiLabel, text.label);
  }
}
