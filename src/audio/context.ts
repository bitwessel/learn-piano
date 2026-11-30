/** One shared AudioContext for playback and microphone analysis. */
let ctx: AudioContext | null = null;

export function getAudioContext(): AudioContext {
  if (!ctx) {
    const Ctor: typeof AudioContext = window.AudioContext ?? (window as any).webkitAudioContext;
    ctx = new Ctor({ latencyHint: 'interactive' });
  }
  return ctx;
}

/** Browsers start the context suspended; call this from a user gesture (click/keydown). */
export async function resumeAudio(): Promise<void> {
  const c = getAudioContext();
  if (c.state !== 'running') await c.resume();
}
