import { KeySource } from './keySource';

const NO_DEVICE = 'No MIDI keyboard connected';

function describeFailure(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'MIDI access was blocked. Allow MIDI devices for this site in your browser settings, then try again.';
  }
  const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
  return `Could not connect to MIDI devices${detail}.`;
}

/** Web MIDI keyboard input: listens on every connected input port, on any channel. */
export class MidiInput extends KeySource {
  static readonly supported: boolean =
    typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';

  private access: MIDIAccess | null = null;
  private starting: Promise<void> | null = null;
  /** Bumped by stop() so a permission prompt answered afterwards is ignored. */
  private epoch = 0;
  private readonly ports = new Map<string, MIDIInput>();

  constructor() {
    super('midi');
  }

  /** True while at least one MIDI input is connected and being listened to. */
  override get active(): boolean {
    return this.ports.size > 0;
  }

  get deviceNames(): string[] {
    return [...this.ports.values()].map((port) => port.name || port.manufacturer || 'MIDI device');
  }

  /** Asks for MIDI permission and starts listening. Safe to call repeatedly. */
  start(): Promise<void> {
    if (this.access) return Promise.resolve();
    if (!this.starting) {
      const attempt = this.connect().finally(() => {
        if (this.starting === attempt) this.starting = null;
      });
      this.starting = attempt;
    }
    return this.starting;
  }

  stop(): void {
    this.epoch++;
    this.starting = null;
    if (!this.access) return;
    this.access.onstatechange = null;
    this.access = null;
    this.sync();
  }

  private async connect(): Promise<void> {
    const epoch = this.epoch;
    try {
      if (!MidiInput.supported) {
        throw new Error('This browser does not support MIDI keyboards. Try Chrome, Edge or Firefox.');
      }
      let access: MIDIAccess;
      try {
        access = await navigator.requestMIDIAccess({ sysex: false });
      } catch (err) {
        throw new Error(describeFailure(err));
      }
      if (epoch !== this.epoch) return;
      this.access = access;
      access.onstatechange = () => this.sync();
      this.sync(true);
    } catch (err) {
      const error = (err as Error).message;
      if (epoch === this.epoch) this.emit('status', { active: false, label: error, error });
      throw err;
    }
  }

  /** Brings the listened-to ports in line with what is currently plugged in. */
  private sync(announce = false): void {
    const connected = new Map<string, MIDIInput>();
    this.access?.inputs.forEach((port) => {
      if (port.state === 'connected') connected.set(port.id, port);
    });

    let added = false;
    let removed = false;
    for (const [id, port] of this.ports) {
      if (connected.get(id) === port) continue;
      port.onmidimessage = null;
      this.ports.delete(id);
      removed = true;
    }
    for (const [id, port] of connected) {
      if (this.ports.has(id)) continue;
      // Assigning the handler implicitly opens the port.
      port.onmidimessage = (event) => this.handleMessage(event.data);
      this.ports.set(id, port);
      added = true;
    }
    // A key held on a port that went away will never send its note-off.
    if (removed) this.releaseAll();
    if (!added && !removed && !announce) return;

    const names = this.deviceNames;
    this.emit('status', { active: this.active, label: names.length ? names.join(', ') : NO_DEVICE });
  }

  private handleMessage(data: Uint8Array | null): void {
    if (!data || data.length < 3) return;
    const kind = data[0] & 0xf0;
    const velocity = data[2];
    if (kind === 0x90 && velocity > 0) this.noteOn(data[1], velocity / 127);
    else if (kind === 0x80 || kind === 0x90) this.noteOff(data[1]);
  }
}
