/**
 * Microphone note verification for wait mode — pure DSP, no DOM/WebAudio.
 *
 * The detector is told which notes are expected (`arm`) and decides from the
 * audio whether exactly those piano keys were just struck. It never tries to
 * transcribe blindly; every decision is "is this known note there, and is it
 * new?", answered from spectral peaks:
 *
 *  1. Multi-resolution spectra. Each hop (~21 ms) Hann-windowed FFTs of three
 *     lengths (~90/180/360 ms) are taken from the latest samples. A key is
 *     judged in every window that suits its register: a long one separates it
 *     from ringing neighbours, a short one reacts faster.
 *  2. Peaks: local maxima that stand clear of the local noise floor, refined
 *     by parabolic interpolation. Each peak gets a *rise*: how far it stands
 *     above the level at that frequency about half a window ago.
 *  3. A rise only counts as a hammer strike if it is abrupt. An abrupt onset
 *     splashes energy across the neighbouring bins; a partial that merely
 *     swells back (beating strings do that, by 10 dB and more) does not, and
 *     is then held to a stricter test: louder than anything heard at that
 *     frequency during the last 1–1.5 s. (A key struck again more softly
 *     than a moment ago fails that test by nature; see `evaluate` and
 *     `ownEvidence` for what vouches for it instead.)
 *  4. A key is *struck* when the risen peaks include a pattern of its partials
 *     (stiff-string positions, register-dependent windows, tuning offset
 *     followed automatically) that only this key explains — see `struck`.
 *  5. A lower key whose harmonic lands on the target would also satisfy (4),
 *     so the partials that only that lower key has are checked; if they rose
 *     too, the target is vetoed — unless other expected notes explain them.
 *     In a chord, each note must likewise show partials of its own.
 *  6. One strike serves one arm() round: afterwards that key (and keys whose
 *     fundamental is one of its harmonics) is blocked for as long as the
 *     strike can still look new in the analysis window.
 *  7. A second, independent test (`presence`): a note that was not sounding
 *     a moment ago and now sounds clearly and steadily — with partials of its
 *     own, starting together with a strike, nothing unexplained sounding and
 *     no lower key to account for it — is accepted too. Phones level their
 *     input and flatten the attack of the quieter notes of a chord, which the
 *     strike test needs; their presence survives.
 *  8. Chords (and, with `lenientSingles`, single notes) get a second chance: a note that stayed unverified in a strike
 *     that verified most of the chord and contained nothing unexpected is
 *     judged more gently on the next strike (see LENIENT_RANGE_DB), so a
 *     correctly played step cannot stay stuck.
 *
 * What it cannot tell apart: an expected note that coincides with a low
 * harmonic of another expected, lower note (octave doublings and the like) is
 * accepted together with the lower one.
 */
import type { MicSensitivity } from '../types';
import { RealFFT, hannWindow } from './fft';

export interface DetectorResult {
  /** Armed notes recognised since the previous call. */
  hits: number[];
  /** True once per arm(): every armed note has been struck and they sound together. */
  complete: boolean;
  /** Best guess of the notes sounding now (display only). */
  heard: number[];
  /** Input level 0..1 for a meter. */
  level: number;
}

export interface DetectorOptions {
  /** Concert pitch in Hz. */
  a4: number;
  /** Starting whole-instrument tuning offset in cents (old pianos are often flat). */
  tuningCents: number;
  /** Follow the instrument's tuning offset (estimated from the played notes, clamped to ±maxTuningCents). */
  adaptTuning: boolean;
  maxTuningCents: number;
  /** A partial may sit this many cents either side of its expected position. */
  toleranceCents: number;
  /** A spectral peak must stand this many dB above the noise floor of its neighbourhood. */
  prominenceDb: number;
  /** Peaks below this level (dB re full-scale sine) are ignored. */
  silenceDb: number;
  /** Peaks more than this far below the loudest bin of the frame are ignored. */
  dynamicRangeDb: number;
  /** A peak is new when it stands this many dB above the recent past at its frequency. */
  riseDb: number;
  /** A strike this long before arm() still counts (the player may be slightly ahead). */
  lookbackSeconds: number;
  /** Partials that only a lower key has must be within this many dB of the target to veto it. */
  subharmonicRangeDb: number;
  /** A latched note is dropped again after this many frames without its partials. */
  releaseFrames: number;
  /** Use the double-length window for keys below middle C (better resolution among ringing notes; costs CPU). */
  lowBand: boolean;
  /** The low partials of a struck key lie within this range of the loudest partial that rose at the time. */
  struckRangeDb: number;
  /** Give single notes the second chance chords get (see LENIENT_RANGE_DB), not only chords. */
  lenientSingles: boolean;
  /**
   * Second way to recognise a note, besides the strike test: it was not sounding a moment ago and
   * now sounds clearly and steadily, with partials of its own and no lower key to explain it. It
   * catches notes whose attack the phone's automatic level control has flattened (the quieter
   * notes of a chord, mostly).
   */
  presence: boolean;
  /** …it must have grown this much above anything heard at its pitch since shortly before arm()… */
  presenceRiseDb: number;
  /** …lie within this range of the loudest peak in the frame… */
  presenceRangeDb: number;
  /** …and keep doing so for this many frames. */
  presenceFrames: number;
  /** Also accept each expected note an octave higher or lower (instruments with fewer keys). */
  octaves: boolean;
  /** Per-frame diagnostics of the armed notes (tests/tuning only). */
  trace?: (t: DetectorTrace) => void;
}

export interface DetectorTrace {
  time: number;
  midi: number;
  /** Partial masks (bit k-1) of the note's primary view. */
  present: number;
  fresh: number;
  struck: boolean;
  vetoed: boolean;
  blocked: boolean;
  streak: number;
  latched: boolean;
}

const DEFAULTS: DetectorOptions = {
  a4: 440,
  tuningCents: 0,
  adaptTuning: true,
  maxTuningCents: 45,
  toleranceCents: 35,
  prominenceDb: 13,
  silenceDb: -85,
  dynamicRangeDb: 50,
  riseDb: 6,
  lookbackSeconds: 0.3,
  subharmonicRangeDb: 20,
  releaseFrames: 4,
  lowBand: true,
  octaves: false,
  struckRangeDb: 18,
  lenientSingles: true,
  presence: true,
  presenceRiseDb: 12,
  presenceRangeDb: 22,
  presenceFrames: 4,
};

/** How readily a strike is believed, for the player to choose (DEFAULTS are 'normal'). */
export type Sensitivity = MicSensitivity;

/**
 * Measured on the evaluation suite (tests/detector.sweep.test.ts, `SWEEP_OPTS`). 'high' hears
 * clearly more chords through a phone and a keyboard's speakers, more repeated notes (under the
 * pedal especially) and more quiet or distant playing, at
 * the price of an occasional early completion of a rolled chord and, rarely, a chord accepted
 * without its root. 'very-high' hears more again, but now and then takes a ringing note for a new
 * strike. 'normal' is what the CI evaluation gates hold the detector to.
 */
export const SENSITIVITY: Record<Sensitivity, Partial<DetectorOptions>> = {
  normal: { riseDb: 6, prominenceDb: 13, struckRangeDb: 18, presenceRiseDb: 12, presenceRangeDb: 22, presenceFrames: 4 },
  high: { riseDb: 5, prominenceDb: 13, struckRangeDb: 18, presenceRiseDb: 10, presenceRangeDb: 26, presenceFrames: 3 },
  'very-high': { riseDb: 4, prominenceDb: 11, struckRangeDb: 22, presenceRiseDb: 8, presenceRangeDb: 30, presenceFrames: 3 },
};

const LOWEST_MIDI = 21;
const HIGHEST_MIDI = 108;
const HOP_SECONDS = 0.0213;
const MAX_PARTIALS = 10;
const MAX_PEAKS = 320;
const HISTORY_FRAMES = 40;
/** A partial counts as risen once it rose in two of the last four frames: the partials of one strike
 *  clear the thresholds at slightly different moments, and a single-frame flicker should not count. */
const RECENT_FRAMES = 4;

/** The local floor is a low percentile of the dB values in a sliding neighbourhood (robust against the peaks themselves). */
const FLOOR_BLOCK = 16;
const FLOOR_HALF_WIDTH = 24;
const FLOOR_PERCENTILE = 0.35;
/** A peak is compared with what was there at least this long ago (and at least half a window ago). */
const MIN_LAG_SECONDS = 0.085;
/** Near the noise floor a peak flickers by several dB on its own: only growth beyond this zone counts. */
const NOISE_ZONE_DB = 12;
/** Lift of the local floor that marks an abrupt onset (see point 3 above). */
const SPLASH_DB = 4;
/** The skirt of an onset lies 25–30 dB under the rising peak. A floor that follows a peak from much
 *  further down is something else (e.g. the noise a lossy codec adds around a tone). */
const SPLASH_MAX_DEPTH_DB = 40;
const LONG_MEMORY_SECONDS = 0.5; // per bucket; three buckets remember 1.0–1.5 s

/** A partial is only used where the window puts a semitone at least this many bins apart. */
const MIN_SEMITONE_BINS = 1;
/** Partials 1, 5 and 7: keys an octave or a twelfth higher cannot produce them. */
const COPRIME_MASK = 0b1010001;
/** Partials 3, 5, 7 and 9. */
const ODD_UPPER_MASK = 0b101010100;
/** Keys from here up may lack a detectable second partial (few, fast-decaying overtones)… */
const SUPPORT_OPTIONAL_FROM = 72;
/** …and are then accepted on the fundamental alone if it rises this much more than usual… */
const SOLO_EXTRA_DB = 4;
/** …for this many frames in a row without sagging: a tone outlasts the window, the knock of a key or hammer does not. */
const SOLO_FRAMES = 4;
const SOLO_SAG_DB = 6;
/**
 * Progressive leniency (chords; single notes too with `lenientSingles`). When a strike verified at
 * least half of the armed notes (or a single note's strike was heard but not believed),
 * contained no tone that the armed notes cannot explain and drew no lower-key objection against a
 * note, yet left that note unverified, the next strike is judged more gently for that note: a
 * wider level range, no demand for partials of its own, and — if all others are in — its
 * fundamental only has to be sounding clearly. A step that is played correctly can then hardly
 * stay stuck, while a wrong or missing key still fails every time (its fundamental is not there).
 */
const LENIENT_RANGE_DB = 30;
/** "Sounding clearly": on pitch, near the level of the strike, and not the dying rest of something else. */
const CLEARLY_RANGE_DB = 20;
const CLEARLY_SAG_DB = 6;
const CLEARLY_CENTS = 20;
const STRIKE_GAP_FRAMES = 6;
const FOREIGN_RANGE_DB = 12;
const FOREIGN_MIN_HZ = 70;
const FOREIGN_MAX_HZ = 1600;
/** In a chord rolled upwards, a doubtful top note waits this long for evidence of its own turn. */
const ROLL_GAP_SECONDS = 0.045;
const ROLL_WAIT_SECONDS = 0.2;
const LOWER_STIR_RANGE_DB = 12;
/** A struck key's partial stands at least this far above the neighbouring high partials of a lower note. */
const STAND_OUT_DB = 8;
/** A lower key's partials count against the target even if they rise a little less than the target's must. */
const VETO_RISE_MARGIN_DB = 2;
/** Presence test (see `DetectorOptions.presence`): a key struck for an earlier round is left to the strike test this long… */
const PRESENCE_HOLDOFF_SECONDS = 1.2;
/** …the frames this close before a run may belong to its onset and do not count as "before"… */
const PRESENCE_ONSET_FRAMES = 2;
/** …nothing within this range of the loudest peak may be unexplained (see `cluttered`), counting keys
 *  struck for earlier rounds as explained for this long… */
const PRESENCE_CLUTTER_DB = 15;
const PRESENCE_RING_SECONDS = 2.5;
/** …a run must start while something louder than this much below the loudest peak has just risen… */
const PRESENCE_ONSET_RANGE_DB = 20;
/** …below this fundamental the strongest of the first six partials sets the level… */
const PRESENCE_BASS_HZ = 300;
/** …the fundamental must be this close to pitch… */
const PRESENCE_CENTS = 25;
/** …and must not sag by more than this while the run lasts (a knock dies away, a tone does not)… */
const PRESENCE_SAG_DB = 6;
/** …and a lower key within this range of its level that has it among its partials speaks against it. */
const PRESENCE_LOWER_RANGE_DB = 15;
/** Below this key the partial-pattern rule may stand in for a weak fundamental. */
const PATTERN_RULE_BELOW = 60;
/** Below this key microphones lose partials 1–2 as well. */
const DEEP_BASS_BELOW = 36;

/** Registers (fundamental in Hz) and the windows they are judged in: ≥ C5 short only, ≥ C4 not the long one, < C3 not the short one. */
const SHORT_ONLY_HZ = 510;
const MID_FROM_HZ = 255;
const SHORT_FROM_HZ = 127;

/** Peaks used for the tuning estimate: where stretch tuning and inharmonicity are still small. */
const TUNING_MIN_HZ = 200;
const TUNING_MAX_HZ = 1700;
const TUNING_MEMORY = 0.97;

const nextPow2 = (x: number): number => 2 ** Math.ceil(Math.log2(x));
const cents = (ratio: number): number => 1200 * Math.log2(ratio);
const ratioOf = (c: number): number => 2 ** (c / 1200);

/** Stiff-string inharmonicity coefficient by key (f_k = k·f1·√((1+B·k²)/(1+B))), after grand-piano measurements. */
function inharmonicity(midi: number): number {
  return 1.2e-3 * 2 ** ((midi - 78) / 8) + 3e-4 * 2 ** (-(midi - 21) / 6);
}

/** Typical stretch tuning (cents re equal temperament): flat bass, sharp treble. */
function stretchCents(midi: number): number {
  return 2.5 * 2 ** ((midi - 69) / 11) - 3 * 2 ** ((45 - midi) / 12);
}

function popcount(x: number): number {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
}

/** Greatest common divisor of the partial numbers in a mask (0 for the empty mask). */
function partialGcd(mask: number): number {
  let g = 0;
  for (let k = 1; mask; k++, mask >>= 1) {
    if (!(mask & 1)) continue;
    let a = k;
    while (g) [g, a] = [a % g, g];
    g = a;
  }
  return g;
}

interface Band {
  size: number;
  binHz: number;
  bins: number;
  fft: RealFFT;
  window: Float32Array;
  norm: number;
  re: Float32Array;
  im: Float32Array;
  db: Float32Array;
  floor: Float32Array;
  /** Ring of past dB spectra, each bin widened to the max of itself and its neighbours. */
  history: Float32Array[];
  /** Past floors (same ring; kept for the shortest window only, where splashes are looked for). */
  floorHistory: Float32Array[];
  /** Per-bin maxima of the frames that left the ring, in three rotating time buckets. */
  longMax: Float32Array[];
  /** Per floor block: frames for which a recently seen splash still vouches for rising peaks. */
  splashHold: Uint8Array;
  /** Loudest risen peak of each of the last few frames (ring). */
  risenTop: Float32Array;
  lagMin: number;
  /** Seconds after its first detection during which a strike can still show a rise in this band. */
  staleAfter: number;
}

interface BandPeaks {
  /** Loudest risen peak of the last few frames — the level of whatever was struck most recently. */
  top: number;
  count: number;
  freq: Float32Array;
  db: Float32Array;
  rise: Float32Array;
  /** The rise against the recent past alone — not held against the long memory (see `evaluate`). */
  swell: Float32Array;
}

interface FrameRecord {
  seq: number;
  time: number;
  bands: BandPeaks[];
}

/** One key as seen in one analysis band. */
interface NoteView {
  midi: number;
  f0: number;
  band: number;
  /** Frequency window of each partial (index k-1) at zero tuning offset. */
  lo: Float32Array;
  hi: Float32Array;
  /** Bit k-1 set when partial k is resolvable from the neighbouring semitone in this band. */
  usable: number;
  /** Partials a struck key of this register sounds clearly: fewer the higher the key. */
  strong: number;
  needSupport: boolean;
  patternRule: boolean;
  deepBass: boolean;
}

interface ArmedNote {
  midi: number;
  /** The expected note this one stands for (differs from `midi` in an octave-shifted round). */
  expected: number;
  views: NoteView[];
  /** Per view: partials (bit k-1) that no other armed note can produce. */
  own: number[];
  /**
   * Per view: set when the fundamental coincides with the 4th or a higher partial of a lower armed
   * note (and with nothing lower). A struck key towers over that partial's neighbours in the lower
   * note's series — listed here in Hz at zero tuning offset —, and then the fundamental still
   * counts as the key's own evidence.
   */
  contested: (number[] | null)[];
  /** Per view: partials that strikes used by earlier rounds also have, and until when those still look new. */
  borrowed: { until: number; mask: number }[][];
  /** Per view: the risen-partial masks of the last RECENT_FRAMES frames (ring). */
  recent: Int32Array[];
  /** Consecutive frames in which the note passed. */
  streak: number;
  /** Time of the first frame of the current streak — an upper bound for the moment of the strike. */
  streakStart: number;
  /** Frame number of the latest lower-key veto. */
  vetoSeq: number;
  /** Loudest fundamental seen during the current streak. */
  streakDb: number;
  /** Latched on the benefit of the doubt only (see `ownEvidence`), and when. */
  doubt: boolean;
  latchedAt: number;
  /** Latest frame time at which the note passed (also while latched). */
  freshAt: number;
  /** Is its fundamental sounding clearly in the current frame (not far below the level of the strike)? */
  sounds: boolean;
  /** When its strike first showed in the shortest window (comparable between notes), and the frame it last did. */
  stirAt: number;
  stirSeq: number;
  /** Strikes of this round after which the note stayed unverified although nothing spoke against it. */
  tries: number;
  /** A lower key objected to it during the current strike. */
  objected: boolean;
  vetoedUntil: number;
  latched: boolean;
  silent: number;
  /** Presence test (see `presence`): frames in a row the note sounded, its loudest level in them, the
   *  loudest it was heard at before that run, and whether there was a frame before the run at all. */
  presRun: number;
  presPeak: number;
  presBefore: number;
  presSeen: boolean;
  /** Levels of the latest frames before the run, not yet in `presBefore`: they may be its onset. */
  presPend: number[];
}

/**
 * One way of playing the expected notes, matched on its own: the notes as written, or (with
 * `octaves`) the whole step or a single note of it an octave up or down. The first round that
 * completes completes the step.
 */
interface Round {
  armed: ArmedNote[];
  /** The strike in progress: first frame (-1 = none), quiet frames, anything unexpected in it. */
  strikeSince: number;
  strikeQuiet: number;
  strikeForeign: boolean;
  /** Frame for which `clutter` was last worked out, and the answer (see `cluttered`). */
  clutterSeq: number;
  clutter: boolean;
}

interface ConsumedStrike {
  midi: number;
  start: number;
}

interface Evaluation {
  present: number;
  fresh: number;
  /** Frequency, level and rise of the matched fundamental (0 / -Infinity when absent). */
  f1: number;
  f1Db: number;
  f1Rise: number;
  /** Loudest matched partial that rose, and loudest among the low ones (1–2; 1–4 in the deep bass). */
  freshDb: number;
  lowDb: number;
  /** Loudest of the low partials found, risen or not, and of the first six. */
  lowPresentDb: number;
  /** Level of each partial found (index k-1; -Infinity where none). */
  db: Float32Array;
}

export class NoteDetector {
  /** Number of most recent mono samples `process` expects (a power of two ≤ 32768). */
  readonly frameSize: number;

  private readonly opts: DetectorOptions;
  private readonly sampleRate: number;
  private readonly decimation: number;
  private readonly hop: number; // in analysis-rate samples
  private readonly bands: Band[] = [];
  private readonly views: NoteView[][] = [];
  private readonly frames: FrameRecord[] = [];
  private readonly scratch: Float32Array;
  private readonly sortBuf = new Float32Array(2 * FLOOR_HALF_WIDTH);
  /** Per floor block of the shortest window: how far its loudest bin stands above the floor. */
  private readonly floorDepth: Float32Array;
  private readonly maxWindow: number;
  private readonly bucketFrames: number;
  private frameCount = 0; // frames analysed since the last discontinuity
  private frameIndex = 0; // total frames analysed
  private nextEnd = Number.NaN; // absolute input-sample index where the next analysis window ends
  private lastEnd = Number.NaN;

  private tuning: number;
  private tuneRe = 0;
  private tuneIm = 0;
  private tuneWeight = 0;
  private tuneCount = 0;

  private rounds: Round[] = [];
  /** The round being stepped (methods below read the armed notes and strike state from it). */
  private round: Round = { armed: [], strikeSince: -1, strikeQuiet: 0, strikeForeign: false, clutterSeq: -1, clutter: false };
  private roundDone = true;
  private pendingHits: number[] = [];
  private pendingComplete = false;
  /** Strikes that earlier rounds have used (recent ones only). */
  private consumed: ConsumedStrike[] = [];
  private readonly ev: Evaluation = { present: 0, fresh: 0, f1: 0, f1Db: -Infinity, f1Rise: 0, freshDb: -Infinity, lowDb: -Infinity, lowPresentDb: -Infinity, db: new Float32Array(MAX_PARTIALS) };
  private heard: number[] = [];
  private heardBefore: number[] = [];

  constructor(sampleRate: number, opts: Partial<DetectorOptions> = {}) {
    if (!(sampleRate >= 8000 && sampleRate <= 384000)) throw new Error(`Unsupported sample rate: ${sampleRate}`);
    this.opts = { ...DEFAULTS, ...opts };
    this.sampleRate = sampleRate;
    this.tuning = this.opts.tuningCents;
    this.decimation = sampleRate > 64000 ? Math.round(sampleRate / 48000) : 1;
    const rate = sampleRate / this.decimation;
    this.hop = Math.round(rate * HOP_SECONDS);
    this.bucketFrames = Math.round((LONG_MEMORY_SECONDS * rate) / this.hop);

    // Window lengths: ~90 / ~180 / ~360 ms. AnalyserNode buffers end at 32768 samples, so at
    // very high sample rates the longest window is dropped (and above ~100 kHz all are halved).
    let mid = nextPow2(0.15 * rate);
    const slack = 6 * this.hop;
    const fits = (size: number) => nextPow2((size + slack) * this.decimation) <= 32768;
    while (!fits(mid)) mid /= 2;
    const sizes = [mid / 2, mid];
    if (this.opts.lowBand && fits(mid * 2)) sizes.push(mid * 2);
    this.maxWindow = sizes[sizes.length - 1];
    this.frameSize = nextPow2((this.maxWindow + slack) * this.decimation);
    this.scratch = new Float32Array(this.maxWindow);

    const maxHz = [10000, 5500, 2800];
    sizes.forEach((size, i) => {
      const window = hannWindow(size);
      let sum = 0;
      for (let j = 0; j < size; j++) sum += window[j];
      const binHz = rate / size;
      const bins = Math.min(size / 2 + 1, Math.ceil(Math.min(0.47 * rate, maxHz[i]) / binHz) + FLOOR_HALF_WIDTH);
      const lagMin = Math.round(Math.max(0.5 * size, MIN_LAG_SECONDS * rate) / this.hop);
      const slots = lagMin + 2;
      this.bands.push({
        size,
        binHz,
        bins,
        fft: new RealFFT(size),
        window,
        norm: (2 / sum) ** 2,
        re: new Float32Array(bins),
        im: new Float32Array(bins),
        db: new Float32Array(bins),
        floor: new Float32Array(bins),
        history: Array.from({ length: slots }, () => new Float32Array(bins)),
        floorHistory: i === 0 ? Array.from({ length: slots }, () => new Float32Array(bins)) : [],
        longMax: Array.from({ length: 3 }, () => new Float32Array(bins).fill(-200)),
        splashHold: new Uint8Array(Math.ceil(bins / FLOOR_BLOCK)),
        risenTop: new Float32Array(slots).fill(-Infinity),
        lagMin,
        // The rise ends once the reference frame (lagMin hops back) holds half of the new tone.
        staleAfter: (0.5 * size + (lagMin + 1) * this.hop) / rate,
      });
    });

    this.floorDepth = new Float32Array(Math.ceil(this.bands[0].bins / FLOOR_BLOCK));

    for (let i = 0; i < HISTORY_FRAMES; i++) {
      this.frames.push({
        seq: 0,
        time: -Infinity,
        bands: this.bands.map(() => ({
          top: -Infinity,
          count: 0,
          freq: new Float32Array(MAX_PEAKS),
          db: new Float32Array(MAX_PEAKS),
          rise: new Float32Array(MAX_PEAKS),
          swell: new Float32Array(MAX_PEAKS),
        })),
      });
    }

    // Every key is judged in each window that suits its register: a long one separates it from
    // ringing neighbours, a short one reacts faster and tells quick repetitions apart.
    const last = this.bands.length - 1;
    for (let midi = LOWEST_MIDI; midi <= HIGHEST_MIDI; midi++) {
      const f0 = this.opts.a4 * 2 ** ((midi - 69) / 12);
      const longest = f0 >= SHORT_ONLY_HZ ? 0 : f0 >= MID_FROM_HZ ? 1 : last;
      const shortest = f0 >= SHORT_FROM_HZ ? 0 : Math.min(1, longest);
      const views: NoteView[] = [];
      for (let band = longest; band >= shortest; band--) views.push(this.buildView(midi, band));
      this.views[midi] = views;
    }
  }

  /** Current estimate of the instrument's tuning offset in cents. */
  get tuningCents(): number {
    return this.tuning;
  }

  /**
   * Start a matching round for `notes` (MIDI numbers; null/empty = nothing expected).
   * Strikes already used by an earlier round do not count again.
   */
  arm(notes: number[] | null, time: number): void {
    // Each use below bounds the age itself; the presence test looks back furthest.
    this.consumed = this.consumed.filter((c) => c.start > time - Math.max(1, PRESENCE_RING_SECONDS));
    for (const r of this.rounds) {
      for (const a of r.armed) {
        if (a.latched && !this.consumed.some((c) => c.midi === a.midi && c.start === a.streakStart)) {
          this.consumed.push({ midi: a.midi, start: a.streakStart });
        }
      }
    }
    const unique = [...new Set(notes ?? [])].filter((m) => m >= LOWEST_MIDI && m <= HIGHEST_MIDI);
    // A moved note whose partials all belong to the other notes would pass on the benefit of the
    // doubt (see `ownEvidence`) as soon as those are struck: such a way of playing proves nothing.
    this.rounds = this.variants(unique)
      .map((pairs) => this.newRound(pairs))
      .filter(
        (r, i) =>
          i === 0 || r.armed.every((a) => a.midi === a.expected || a.views.some((v, j) => (a.own[j] & v.usable & v.strong) !== 0)),
      );
    this.round = this.rounds[0] ?? { armed: [], strikeSince: -1, strikeQuiet: 0, strikeForeign: false, clutterSeq: -1, clutter: false };
    this.roundDone = this.rounds.length === 0;
    this.pendingHits = [];
    this.pendingComplete = false;
    if (this.roundDone) return;

    // The player may have struck slightly before the engine armed: replay the recent frames.
    const from = time - this.opts.lookbackSeconds;
    const available = Math.min(this.frameCount, HISTORY_FRAMES);
    for (let age = available - 1; age >= 0 && !this.roundDone; age--) {
      const fr = this.frameAt(age);
      if (fr.time >= from) this.stepRounds(fr);
    }
  }

  /** Accept a note an octave above or below the expected one (keyboards with fewer keys; see `Round`). Takes effect at the next arm(). */
  setOctaves(on: boolean): void {
    this.opts.octaves = on;
  }

  setSensitivity(level: Sensitivity): void {
    Object.assign(this.opts, SENSITIVITY[level]);
  }

  /**
   * The ways the expected notes may be played, as [played, expected] pairs per way: as written first,
   * then (with `octaves`) the whole step an octave down / up, then each note of a chord on its own.
   */
  private variants(notes: number[]): [number, number][][] {
    if (notes.length === 0) return [];
    const out: [number, number][][] = [notes.map((m) => [m, m])];
    if (!this.opts.octaves) return out;
    const seen = new Set([notes.join(',')]);
    const add = (pairs: [number, number][]) => {
      if (pairs.some(([m]) => m < LOWEST_MIDI || m > HIGHEST_MIDI)) return;
      // A note moved onto another note of the step would let fewer keys pass for the whole step.
      const key = pairs.map(([m]) => m).sort((x, y) => x - y).join(',');
      if (new Set(pairs.map(([m]) => m)).size < pairs.length || seen.has(key)) return;
      seen.add(key);
      out.push(pairs);
    };
    for (const shift of [-12, 12]) add(notes.map((m) => [m + shift, m]));
    if (notes.length > 1) {
      for (let i = 0; i < notes.length; i++) {
        for (const shift of [-12, 12]) add(notes.map((m, j) => [j === i ? m + shift : m, m]));
      }
    }
    return out;
  }

  private newRound(pairs: [number, number][]): Round {
    const armed: ArmedNote[] = pairs.map(([midi, expected]) => ({
      midi,
      expected,
      views: this.views[midi],
      own: [],
      contested: [],
      borrowed: [],
      recent: this.views[midi].map(() => new Int32Array(RECENT_FRAMES)),
      streak: 0,
      streakStart: Number.NaN,
      vetoSeq: -Infinity,
      streakDb: -Infinity,
      doubt: false,
      latchedAt: Number.NaN,
      freshAt: -Infinity,
      sounds: false,
      stirAt: Number.NaN,
      stirSeq: -Infinity,
      tries: 0,
      objected: false,
      vetoedUntil: -Infinity,
      latched: false,
      silent: 0,
      presRun: 0,
      presPeak: -Infinity,
      presBefore: -Infinity,
      presSeen: false,
      presPend: [],
    }));
    const round: Round = { armed, strikeSince: -1, strikeQuiet: 0, strikeForeign: false, clutterSeq: -1, clutter: false };
    this.round = round;
    for (const a of armed) {
      // A note moved an octave down has the note it replaces among its partials: when that one is
      // played (as written, the step not yet complete), its sound must not vouch for the moved note.
      const others = armed.map((x) => x.midi).concat(a.midi < a.expected ? [a.expected] : []);
      a.own = a.views.map((v) => this.partialsNotIn(v, others));
      a.contested = a.views.map((v, i) => this.contestedFundamental(v, a.own[i]));
      a.borrowed = a.views.map((v) =>
        this.consumed
          .filter((c) => c.midi !== a.midi)
          .map((c) => ({ until: c.start + this.bands[v.band].staleAfter, mask: ~this.partialsNotIn(v, [c.midi]) })),
      );
    }
    return round;
  }

  private stepRounds(fr: FrameRecord): void {
    for (const round of this.rounds) {
      this.round = round;
      this.stepRound(fr);
      if (this.roundDone) break;
    }
  }

  private get armed(): ArmedNote[] {
    return this.round.armed;
  }

  /**
   * Feed the most recent `frameSize` mono samples; `time` (seconds) is the time of the end of the buffer.
   * Call every ~20 ms; calls may be irregular — analysis runs on a fixed hop grid derived from `time`.
   */
  process(samples: Float32Array, time: number): DetectorResult {
    if (samples.length < this.frameSize) throw new Error(`process() needs ${this.frameSize} samples, got ${samples.length}`);
    const end = Math.round(time * this.sampleRate);
    const hopIn = this.hop * this.decimation;
    const reach = samples.length - this.maxWindow * this.decimation; // how far back a window may end
    if (Number.isNaN(this.nextEnd) || end < this.lastEnd || end - this.nextEnd > reach) {
      // First call, clock jump, or more audio missed than the buffer holds: start over.
      this.nextEnd = end;
      this.frameCount = 0;
      for (const band of this.bands) for (const bucket of band.longMax) bucket.fill(-200);
    }
    this.lastEnd = end;
    for (; this.nextEnd <= end; this.nextEnd += hopIn) {
      const fr = this.analyse(samples, samples.length - (end - this.nextEnd), this.nextEnd / this.sampleRate);
      if (!this.roundDone) this.stepRounds(fr);
      if (this.frameIndex % 3 === 0) this.updateHeard(fr);
    }

    const result: DetectorResult = {
      hits: this.pendingHits,
      complete: this.pendingComplete,
      heard: this.heard,
      level: this.meter(samples),
    };
    this.pendingHits = [];
    this.pendingComplete = false;
    return result;
  }

  /* ───────────────────────── spectra and peaks ───────────────────────── */

  private frameAt(age: number): FrameRecord {
    return this.frames[(this.frameIndex - 1 - age + HISTORY_FRAMES * 2) % HISTORY_FRAMES];
  }

  private analyse(samples: Float32Array, endOffset: number, time: number): FrameRecord {
    let buf = samples;
    let bufEnd = endOffset;
    if (this.decimation > 1) {
      // Box-filter decimation: content above the analysis band is irrelevant for piano partials.
      const d = this.decimation;
      const out = this.scratch;
      let src = endOffset - out.length * d;
      for (let i = 0; i < out.length; i++, src += d) {
        let s = 0;
        for (let j = 0; j < d; j++) s += samples[src + j];
        out[i] = s / d;
      }
      buf = out;
      bufEnd = out.length;
    }
    const fr = this.frames[this.frameIndex % HISTORY_FRAMES];
    fr.seq = this.frameIndex;
    fr.time = time;
    for (let i = 0; i < this.bands.length; i++) this.analyseBand(this.bands[i], buf, bufEnd, fr.bands[i]);
    if (this.opts.adaptTuning) this.trackTuning(fr.bands[1]);
    this.frameIndex++;
    this.frameCount++;
    return fr;
  }

  private analyseBand(band: Band, buf: Float32Array, end: number, out: BandPeaks): void {
    const { bins, re, im, db, floor, norm, history, lagMin } = band;
    const { prominenceDb, silenceDb, dynamicRangeDb, riseDb } = this.opts;
    band.fft.forward(buf, end - band.size, band.window, re, im, bins);
    let maxDb = -Infinity;
    for (let b = 0; b < bins; b++) {
      const v = 10 * Math.log10((re[b] * re[b] + im[b] * im[b]) * norm + 1e-14);
      db[b] = v;
      if (v > maxDb) maxDb = v;
    }
    this.localFloor(db, floor, bins, band === this.bands[0] ? this.floorDepth : null);

    const slots = history.length;
    const at = (lag: number) => (this.frameCount - lag + slots * 4) % slots;
    const known = this.frameCount > lagMin;
    const slot = history[at(0)];
    const [m0, m1, m2] = band.longMax;
    if (this.frameCount >= slots) {
      // The frame about to be overwritten leaves the short look-back: remember its levels long-term.
      const bucket = band.longMax[Math.floor(this.frameCount / this.bucketFrames) % 3];
      if (this.frameCount % this.bucketFrames === 0) bucket.fill(-200);
      for (let b = 0; b < bins; b++) if (slot[b] > bucket[b]) bucket[b] = slot[b];
    }
    // Splashes are looked for in the shortest window only (best time resolution: it tells strikes
    // 100 ms apart from each other) and vouch for peaks at those frequencies in every band. A splash
    // is brief — the onset has to sit near the middle of the window —, the rise it vouches for lasts longer.
    const hold = band.splashHold;
    const fast = this.bands[0];
    const pastFloor = fast.floorHistory[(this.frameCount - fast.lagMin + fast.history.length * 4) % fast.history.length];
    const scale = band.binHz / fast.binHz;
    const splashKnown = this.frameCount > fast.lagMin;
    for (let i = 0, b = FLOOR_BLOCK / 2; i < hold.length; i++, b += FLOOR_BLOCK) {
      const fb = Math.min(fast.bins - 1, Math.round(b * scale));
      const lifted = splashKnown && fast.floor[fb] - pastFloor[fb] >= SPLASH_DB;
      if (lifted && this.floorDepth[(fb / FLOOR_BLOCK) | 0] <= SPLASH_MAX_DEPTH_DB) hold[i] = lagMin + 2;
      else if (hold[i] > 0) hold[i]--;
    }

    const past1 = history[at(lagMin)];
    const past2 = history[at(lagMin + 1)];
    const gate = Math.max(silenceDb, maxDb - dynamicRangeDb);
    const firstBin = Math.max(2, Math.ceil(24 / band.binHz));
    let count = 0;
    let risenNow = -Infinity;
    for (let b = firstBin; b < bins - 1 && count < MAX_PEAKS; b++) {
      const v = db[b];
      if (v < gate || v <= db[b - 1] || v < db[b + 1] || v - floor[b] < prominenceDb) continue;
      const left = db[b - 1];
      const right = db[b + 1];
      const p = (0.5 * (left - right)) / (left - 2 * v + right);
      const peakDb = v - 0.25 * (left - right) * p;
      let rise = 0;
      let swell = 0;
      if (known) {
        const ref = Math.max(silenceDb - 6, floor[b] + NOISE_ZONE_DB, past1[b], past2[b]);
        swell = peakDb - ref;
        rise = hold[(b / FLOOR_BLOCK) | 0] === 0 ? peakDb - Math.max(ref, m0[b], m1[b], m2[b]) : swell;
      }
      out.freq[count] = (b + p) * band.binHz;
      out.db[count] = peakDb;
      out.rise[count] = rise;
      out.swell[count] = swell;
      count++;
      if (rise >= riseDb && peakDb > risenNow) risenNow = peakDb;
    }
    out.count = count;
    band.risenTop[at(0)] = risenNow;
    out.top = -Infinity;
    for (let i = 0; i < slots; i++) if (band.risenTop[i] > out.top) out.top = band.risenTop[i];

    slot[0] = Math.max(db[0], db[1]);
    for (let b = 1; b < bins - 1; b++) slot[b] = Math.max(db[b - 1], db[b], db[b + 1]);
    slot[bins - 1] = Math.max(db[bins - 2], db[bins - 1]);
    if (band === fast) band.floorHistory[at(0)].set(floor);
  }

  /**
   * Noise-floor estimate per bin: a low percentile of the surrounding dB values, computed block-wise.
   * `depth` (optional, per block) receives how far the loudest bin of the neighbourhood stands above it.
   */
  private localFloor(db: Float32Array, floor: Float32Array, bins: number, depth: Float32Array | null): void {
    const tmp = this.sortBuf;
    for (let start = 0; start < bins; start += FLOOR_BLOCK) {
      const centre = start + FLOOR_BLOCK / 2;
      const lo = Math.max(0, centre - FLOOR_HALF_WIDTH);
      const hi = Math.min(bins, centre + FLOOR_HALF_WIDTH);
      let n = 0;
      for (let b = lo; b < hi; b++) {
        const v = db[b];
        let i = n++;
        for (; i > 0 && tmp[i - 1] > v; i--) tmp[i] = tmp[i - 1];
        tmp[i] = v;
      }
      const level = tmp[Math.floor(n * FLOOR_PERCENTILE)];
      const stop = Math.min(bins, start + FLOOR_BLOCK);
      for (let b = start; b < stop; b++) floor[b] = level;
      if (depth) depth[start / FLOOR_BLOCK] = tmp[n - 1] - level;
    }
  }

  /** Index of the strongest peak with lo ≤ freq ≤ hi, or -1. */
  private findPeak(peaks: BandPeaks, lo: number, hi: number): number {
    const { freq, db, count } = peaks;
    let a = 0;
    let b = count;
    while (a < b) {
      const m = (a + b) >> 1;
      if (freq[m] < lo) a = m + 1;
      else b = m;
    }
    let best = -1;
    for (let i = a; i < count && freq[i] <= hi; i++) if (best < 0 || db[i] > db[best]) best = i;
    return best;
  }

  /**
   * Whole-instrument tuning offset, estimated blindly: strong new peaks of a piano sit on a grid of
   * semitones (fundamentals and their octave/fifth partials), so the circular mean of their distance
   * to the equal-tempered grid is the offset. Only followed while the peaks agree with each other.
   */
  private trackTuning(peaks: BandPeaks): void {
    let top = -Infinity;
    for (let i = 0; i < peaks.count; i++) if (peaks.db[i] > top) top = peaks.db[i];
    let used = 0;
    for (let i = 0; i < peaks.count; i++) {
      const f = peaks.freq[i];
      if (f < TUNING_MIN_HZ || f > TUNING_MAX_HZ || peaks.rise[i] < this.opts.riseDb || peaks.db[i] < top - 20) continue;
      const semis = 12 * Math.log2(f / this.opts.a4);
      const angle = 2 * Math.PI * (semis - Math.round(semis));
      const w = 10 ** ((peaks.db[i] - top) / 20);
      this.tuneRe += w * Math.cos(angle);
      this.tuneIm += w * Math.sin(angle);
      this.tuneWeight += w;
      used++;
    }
    if (!used) return;
    this.tuneCount += used;
    const agreement = Math.hypot(this.tuneRe, this.tuneIm) / this.tuneWeight;
    if (this.tuneCount >= 6 && agreement > 0.75) {
      const max = this.opts.maxTuningCents;
      const estimate = (Math.atan2(this.tuneIm, this.tuneRe) * 100) / (2 * Math.PI);
      this.tuning = Math.min(max, Math.max(-max, this.tuning + 0.5 * (estimate - this.tuning)));
    }
    this.tuneRe *= TUNING_MEMORY;
    this.tuneIm *= TUNING_MEMORY;
    this.tuneWeight *= TUNING_MEMORY;
    this.tuneCount *= TUNING_MEMORY;
  }

  /* ───────────────────────── note model ───────────────────────── */

  private buildView(midi: number, band: number): NoteView {
    const { a4, toleranceCents } = this.opts;
    const f0 = a4 * 2 ** ((midi - 69) / 12) * ratioOf(stretchCents(midi));
    const { binHz, bins } = this.bands[band];
    const maxHz = (bins - FLOOR_HALF_WIDTH) * binHz;
    const B = inharmonicity(midi);
    const tol = ratioOf(toleranceCents);
    const count = Math.min(MAX_PARTIALS, Math.floor(maxHz / f0));
    const lo = new Float32Array(count);
    const hi = new Float32Array(count);
    let usable = 0;
    for (let k = 1; k <= count; k++) {
      // Real strings are 0…3.5× as stiff as the nominal model, which only ever moves partials sharp.
      const stiff = Math.min(Math.sqrt((1 + 3.5 * B * k * k) / (1 + 3.5 * B)), ratioOf(30));
      lo[k - 1] = (k * f0) / tol;
      hi[k - 1] = k * f0 * stiff * tol;
      if (k * f0 * (2 ** (1 / 12) - 1) >= MIN_SEMITONE_BINS * binHz) usable |= 1 << (k - 1);
    }
    return {
      midi,
      f0,
      band,
      lo,
      hi,
      usable,
      strong: (1 << (f0 >= SHORT_ONLY_HZ ? 2 : f0 >= MID_FROM_HZ ? 3 : f0 >= SHORT_FROM_HZ ? 4 : 6)) - 1,
      needSupport: midi < SUPPORT_OPTIONAL_FROM && count >= 2,
      patternRule: midi < PATTERN_RULE_BELOW,
      deepBass: midi < DEEP_BASS_BELOW,
    };
  }

  /** Which partials of the note are present / newly risen in this frame (result in the shared `this.ev`). */
  private evaluate(view: NoteView, fr: FrameRecord): Evaluation {
    const ev = this.ev;
    const peaks = fr.bands[view.band];
    const tune = ratioOf(this.tuning);
    ev.present = 0;
    ev.fresh = 0;
    ev.f1 = 0;
    ev.f1Db = -Infinity;
    ev.f1Rise = 0;
    ev.freshDb = -Infinity;
    ev.lowDb = -Infinity;
    ev.lowPresentDb = -Infinity;
    ev.db.fill(-Infinity);
    const low = view.deepBass ? 4 : 2;
    let soft = false;
    for (let i = 0; i < view.lo.length; i++) {
      const bit = 1 << i;
      if (!(view.usable & bit)) continue;
      const p = this.findPeak(peaks, view.lo[i] * tune, view.hi[i] * tune);
      if (p < 0) continue;
      ev.present |= bit;
      if (i < low && peaks.db[p] > ev.lowPresentDb) ev.lowPresentDb = peaks.db[p];
      ev.db[i] = peaks.db[p];
      if (i === 0) {
        ev.f1 = peaks.freq[p];
        ev.f1Db = peaks.db[p];
        ev.f1Rise = peaks.rise[p];
      }
      if (peaks.rise[p] >= this.opts.riseDb) {
        ev.fresh |= bit;
        if (peaks.db[p] > ev.freshDb) ev.freshDb = peaks.db[p];
        if (i < low && peaks.db[p] > ev.lowDb) ev.lowDb = peaks.db[p];
      } else if (i === 0 && peaks.swell[p] >= this.opts.riseDb + SOLO_EXTRA_DB) {
        soft = true;
      }
    }
    // A key struck again more softly than a moment ago: its fundamental comes up abruptly from
    // what was left of the earlier tone, yet stays below what the long memory holds, and the faint
    // splash of a soft strike does not always lift the floor around it. A strike is one event,
    // though: when the 2nd or 3rd partial passed the strict test in this very frame, a fundamental
    // that rose along with it belongs to the same strike. It has to rise by clearly more than
    // `riseDb` for that: a ringing tail in noise must not ride on a chance splash next to it.
    if (soft && (ev.fresh & 0b110) !== 0) {
      ev.fresh |= 1;
      if (ev.f1Db > ev.freshDb) ev.freshDb = ev.f1Db;
      if (ev.f1Db > ev.lowDb) ev.lowDb = ev.f1Db;
    }
    return ev;
  }

  /** Fundamental plus a low partial: no other key has both (except lower keys, see `lowerKeyStruck`). */
  private hasFundamental(view: NoteView, mask: number, soloOk: boolean): boolean {
    return (mask & 1) !== 0 && ((mask & 0b110) !== 0 || (!view.needSupport && soloOk));
  }

  /**
   * Identification without the fundamental (bass notes on small microphones): a low partial — a
   * close chord higher up does not fake those —, a partial that the octave and twelfth above
   * lack, and three in total. In the lowest octave partials 3–4 may stand in if four are found.
   */
  private hasPattern(view: NoteView, mask: number): boolean {
    if (!view.patternRule || (mask & COPRIME_MASK) === 0) return false;
    const n = popcount(mask);
    return view.deepBass ? n >= 4 && (mask & 0b1111) !== 0 : n >= 3 && (mask & 0b11) !== 0;
  }

  /**
   * Was this key just struck, judging by which of its partials rose (`fresh`, debounced)?
   * Returns 0 (no), 2 (yes) or 1 (yes, but on a lone fundamental — see SOLO_FRAMES).
   */
  private struck(view: NoteView, ev: Evaluation, fresh: number): 0 | 1 | 2 {
    if (this.hasFundamental(view, fresh, false) || this.hasPattern(view, fresh)) return 2;
    // Re-strike of a string that is still ringing: its fundamental hardly grows (the hammer adds to
    // the vibration with arbitrary phase), but the faster-decaying upper partials jump. One wrong
    // key can only raise partials that share a factor (every 2nd, every 3rd …), hence the gcd; and
    // since a single beating partial may swell by itself at the wrong moment, the partials that the
    // octave above lacks must testify twice (two of them, or one plus a growing fundamental).
    // The same test serves a key struck while its lower octave rings on: its low partials land on
    // that note's ringing ones and hardly rise, the upper ones (4–6) do.
    const ringing = (ev.present & 1) !== 0 && this.hasFundamental(view, ev.present, true);
    if (ringing && popcount(fresh & 0b111110) >= 2 && partialGcd(fresh) === 1) {
      const odd = popcount(fresh & ODD_UPPER_MASK) + (ev.f1Rise >= this.opts.riseDb / 2 ? 1 : 0);
      if (odd >= 2) return 2;
    }
    return this.hasFundamental(view, fresh, ev.f1Rise >= this.opts.riseDb + SOLO_EXTRA_DB) ? 1 : 0;
  }

  private sounding(view: NoteView, ev: Evaluation): boolean {
    return this.hasFundamental(view, ev.present, true) || this.hasPattern(view, ev.present);
  }

  /** Partials of `view` (bit k-1) that are not also partials of any of the other keys `midis`. */
  private partialsNotIn(view: NoteView, midis: number[]): number {
    let mask = 0;
    for (let i = 0; i < view.lo.length; i++) {
      const f = Math.sqrt(view.lo[i] * view.hi[i]);
      if (!midis.some((m) => m !== view.midi && this.isPartialOf(f, m, 1))) mask |= 1 << i;
    }
    return mask;
  }

  /**
   * Partials shared with the other expected notes — or with notes that were struck a moment ago
   * for an earlier step and still look new — prove nothing: the evidence must come from the
   * partials only this key has — among those it can be expected to sound clearly (`strong`); its
   * faint upper partials are not insisted on. A note with none (the octave above another armed
   * note, say) cannot be told from its absence and is given the benefit of the doubt.
   * Returns 0 (evidence missing), 2 (evidence found) or 1 (benefit of the doubt).
   */
  private ownEvidence(view: NoteView, own: number, fresh: number, present: number): 0 | 1 | 2 {
    const mine = own & view.usable & view.strong;
    const n = popcount(mine);
    if (n === 0) return 1; // benefit of the doubt
    if ((mine & fresh & 1) !== 0) return 2;
    if (popcount(mine & fresh) >= (n <= 3 ? 1 : 2)) return 2;
    // Struck again more softly than a moment ago, the key's strong partials still ring from the
    // earlier strike and hardly rise; the faster-decaying upper ones do. Two of those that only
    // this key has then testify instead (one alone may be another key's near miss).
    return (mine & present) !== 0 && popcount(own & view.usable & ~view.strong & fresh) >= 2 ? 2 : 0;
  }

  /** The partials that count as this note's own in this frame (bit k-1). */
  private ownNow(a: ArmedNote, i: number, fr: FrameRecord, ev: Evaluation): number {
    const around = a.contested[i];
    let own = a.own[i] | (around && this.standsOut(a.views[i], around, fr, ev) ? 1 : 0);
    for (const b of a.borrowed[i]) if (fr.time <= b.until) own &= ~b.mask;
    return own;
  }

  /**
   * Are the target's partials better explained by a lower key (f0/d) that was struck instead — its
   * other partials rose too and nothing expected accounts for them? `base` is the target's
   * fundamental frequency and `level` the level of its evidence, as found in whichever window saw
   * the strike; the lower key is looked for in the window of `target`.
   * Returns 0 (no), 2 (yes) or 1 (yes, but only on faint witnesses: the target's own onset splashes
   * onto whatever rings between its partials — which is where the witnesses sit — and can lift a
   * faint ringing peak by a few dB for a frame, so that verdict has to repeat before it counts).
   */
  private lowerKeyStruck(target: NoteView, fr: FrameRecord, base: number, level: number): 0 | 1 | 2 {
    const peaks = fr.bands[target.band];
    const band = this.bands[target.band];
    const { riseDb, subharmonicRangeDb } = this.opts;
    const tol = ratioOf(40);
    const maxHz = (band.bins - FLOOR_HALF_WIDTH) * band.binHz;
    let verdict: 0 | 1 | 2 = 0;
    for (let d = 2; d <= 6; d++) {
      if (base / d < 25) break;
      let evidence = 0;
      let strong = 0;
      for (let j = 1; j <= Math.max(20, 4 * d + 1) && strong < 2; j++) {
        if (j % d === 0) continue;
        const f = (base * j) / d;
        // Where this window cannot tell semitones apart a witness is looked for (and explained
        // away by an expected note) within most of a bin instead of a fraction of a semitone.
        const slack = f * (2 ** (1 / 12) - 1) < MIN_SEMITONE_BINS * band.binHz ? 0.7 * band.binHz : 0;
        const half = Math.max(f * (tol - 1), slack);
        if (f + half > maxHz) break;
        const p = this.findPeak(peaks, f - half, f + half);
        if (p < 0 || this.explained(peaks.freq[p], target, band, fr.time, slack)) continue;
        const db = peaks.db[p];
        const rise = peaks.rise[p];
        const near = db >= level - 10;
        if (j === 1 && near) {
          // The lower key's own fundamental. A re-struck ringing string hardly raises its fundamental
          // (see `struck`), so clear growth settles the case; if it merely sounds, one more of its
          // partials rising along is enough.
          const growing = (rise >= riseDb / 2 && db >= level - 3) || rise >= riseDb - 1;
          evidence += growing ? 2 : 1;
          strong += growing ? 2 : 1;
        } else if (rise >= riseDb - VETO_RISE_MARGIN_DB && db >= level - subharmonicRangeDb) {
          evidence++;
          if (near) strong++;
        }
      }
      if (strong >= 2) return 2;
      if (evidence >= 2) verdict = 1;
    }
    return verdict;
  }

  /** Is a new tone, at least `level` loud and not explained by expected notes, rising below the key in its window? */
  private risingBelow(view: NoteView, fr: FrameRecord, level: number): boolean {
    const peaks = fr.bands[view.band];
    const band = this.bands[view.band];
    const limit = view.f0 * ratioOf(this.tuning - 100);
    for (let i = 0; i < peaks.count && peaks.freq[i] < limit; i++) {
      if (peaks.rise[i] < this.opts.riseDb || peaks.db[i] < level) continue;
      if (!this.explained(peaks.freq[i], view, band, fr.time)) return true;
    }
    return false;
  }

  /**
   * Is `freq` a partial of another expected note, or of a strike an earlier round used that is still
   * rising in `band`? `slack` (Hz) widens the match where the window is too coarse for cents.
   */
  private explained(freq: number, target: NoteView, band: Band, time: number, slack = 0): boolean {
    const tune = ratioOf(this.tuning);
    const fits = (midi: number): boolean => {
      if (this.isPartialOf(freq, midi, tune, 40)) return true;
      const f0 = this.views[midi][0].f0 * tune;
      return slack > 0 && freq > f0 - slack && Math.abs(freq - Math.round(freq / f0) * f0) <= slack;
    };
    for (const a of this.armed) if (a.midi !== target.midi && fits(a.midi)) return true;
    const horizon = time - band.staleAfter;
    for (const c of this.consumed) if (c.start >= horizon && c.midi !== target.midi && fits(c.midi)) return true;
    return false;
  }

  /**
   * Frames up to this time cannot prove a new strike of the key: a strike of the same key — or of a
   * lower key that has this key's fundamental among its harmonics — was used by an earlier round.
   */
  private blockedUntil(view: NoteView): number {
    let start = -Infinity;
    const f0 = view.f0 * ratioOf(this.tuning);
    for (const c of this.consumed) {
      if (c.midi > view.midi || c.start <= start) continue;
      if (c.midi === view.midi || this.isPartialOf(f0, c.midi)) start = c.start;
    }
    return start + this.bands[view.band].staleAfter;
  }

  /** Which of the first `limit` partials of the key `freq` is (stiff strings push the high ones sharp), or 0. */
  private partialNumber(freq: number, midi: number, tune = ratioOf(this.tuning), limit = 16): number {
    const r = freq / (this.views[midi][0].f0 * tune);
    const nearest = Math.round(r);
    const B = 3.5 * inharmonicity(midi);
    for (let k = Math.min(nearest, limit); k >= 1 && k >= nearest - 1; k--) {
      const off = cents(r / k);
      if (off >= -50 && off <= 50 + Math.min(30, cents(Math.sqrt(1 + B * k * k)))) return k;
    }
    return 0;
  }

  private isPartialOf(freq: number, midi: number, tune = ratioOf(this.tuning), limit = 16): boolean {
    return this.partialNumber(freq, midi, tune, limit) > 0;
  }

  /** See `ArmedNote.contested`. */
  private contestedFundamental(view: NoteView, own: number): number[] | null {
    if (own & 1 || !(view.usable & 1)) return null;
    const around: number[] = [];
    for (const a of this.armed) {
      const q = a.midi === view.midi ? 0 : this.partialNumber(view.f0, a.midi, 1);
      if (!q) continue;
      if (q < 4) return null;
      const f0 = this.views[a.midi][0].f0;
      for (const n of [q - 1, q + 1]) {
        // A neighbour that another expected note also feeds says nothing about the lower note's series.
        if (!this.armed.some((x) => x.midi !== a.midi && this.isPartialOf(n * f0, x.midi, 1))) around.push(n * f0);
      }
    }
    return around;
  }

  /** Does the fundamental stand clear of the lower notes' neighbouring partials (`around`) in this frame? */
  private standsOut(view: NoteView, around: number[], fr: FrameRecord, ev: Evaluation): boolean {
    if (!(ev.present & 1)) return false;
    const peaks = fr.bands[view.band];
    const tune = ratioOf(this.tuning);
    for (const f of around) {
      const p = this.findPeak(peaks, f * tune * ratioOf(-40), f * tune * ratioOf(40));
      if (p >= 0 && peaks.db[p] > ev.f1Db - STAND_OUT_DB) return false;
    }
    return true;
  }

  /* ───────────────────────── matching rounds ───────────────────────── */

  private stepRound(fr: FrameRecord): void {
    const { releaseFrames, trace, lenientSingles, struckRangeDb } = this.opts;
    const chord = this.armed.length > 1;
    // The level of whatever was struck most recently, in whichever window showed it best.
    let top = -Infinity;
    for (const b of fr.bands) if (b.top > top) top = b.top;
    let stirring = false;
    for (const a of this.armed) {
      const lenient = (chord || lenientSingles) && a.tries > 0;
      let struck = 0;
      let doubt = true;
      let blocked = false;
      let vetoed = false;
      let pass = 0;
      let sounding = false;
      let present = 0;
      let fresh = 0;
      let base = 0;
      let level = -Infinity;
      let f1Db = -Infinity;
      let clearly = false;
      for (let i = 0; i < a.views.length; i++) {
        const view = a.views[i];
        const ev = this.evaluate(view, fr);
        if (this.sounding(view, ev)) sounding = true;
        if (
          this.hasFundamental(view, ev.present, true) &&
          ev.f1Db >= top - CLEARLY_RANGE_DB &&
          ev.f1Rise >= -CLEARLY_SAG_DB &&
          Math.abs(cents(ev.f1 / (view.f0 * ratioOf(this.tuning)))) <= CLEARLY_CENTS
        ) {
          clearly = true;
        }
        // Frames inside a block still show the strike an earlier round used: they must not vouch for anything.
        const shut = fr.time <= this.blockedUntil(view);
        const ring = a.recent[i];
        ring[fr.seq & (RECENT_FRAMES - 1)] = shut ? 0 : ev.fresh;
        const [r0, r1, r2, r3] = ring;
        const risen = (r0 & (r1 | r2 | r3)) | (r1 & (r2 | r3)) | (r2 & r3);
        if (i === 0) {
          present = ev.present;
          fresh = risen;
        }
        if (shut) {
          if (ev.fresh) blocked = true;
          continue;
        }
        const kind = this.struck(view, ev, risen);
        if (!kind) continue;
        stirring = true;
        if (view.band === 0) {
          if (fr.seq - a.stirSeq > 2 * STRIKE_GAP_FRAMES) a.stirAt = fr.time;
          a.stirSeq = fr.seq;
        }
        // What a strike sets ringing in other strings and in the room can rise too, tens of dB down.
        const seen = ev.lowDb > -Infinity ? ev.lowDb : ev.freshDb;
        if (seen < top - (lenient ? Math.max(LENIENT_RANGE_DB, struckRangeDb) : struckRangeDb)) continue;
        const proof = lenient && this.hasFundamental(view, risen, false) ? 2 : this.ownEvidence(view, this.ownNow(a, i, fr, ev), risen, ev.present);
        if (!proof) continue;
        // A short window cannot resolve the partials of a deep bass key, so it cannot object to one
        // either: if something unexplained is rising below the note, leave the verdict to the longer windows.
        if (i > 0 && this.risingBelow(view, fr, seen - LOWER_STIR_RANGE_DB)) continue;
        if (proof === 2) doubt = false;
        struck = Math.max(struck, kind);
        const at = ev.fresh & 1 ? ev.f1Db : ev.freshDb;
        if (at > level) {
          level = at;
          base = ev.fresh & 1 ? ev.f1 : view.f0 * ratioOf(this.tuning);
        }
        f1Db = Math.max(f1Db, ev.f1Db);
      }
      if (struck) {
        // Each window has its own view of a lower key: any of them may object.
        let verdict = 0;
        for (const view of a.views) verdict = Math.max(verdict, this.lowerKeyStruck(view, fr, base, level));
        vetoed = verdict > 0;
        if (!vetoed) pass = struck;
        if (verdict === 2 || (verdict === 1 && fr.seq - a.vetoSeq <= RECENT_FRAMES)) {
          // The lower key's strike keeps looking new for a while; it must not pass once its own partials settle.
          a.vetoedUntil = fr.time + this.bands[a.views[0].band].staleAfter;
        }
        if (vetoed) {
          a.vetoSeq = fr.seq;
          a.objected = true;
        }
      }
      if (fr.time <= a.vetoedUntil) pass = 0;
      if (pass) a.freshAt = fr.time;
      a.sounds = clearly;

      if (a.latched) {
        a.silent = sounding ? 0 : a.silent + 1;
        if (pass && !doubt) a.doubt = false;
        if (a.silent >= releaseFrames) {
          a.latched = false;
          a.streak = 0;
        }
      } else if (pass) {
        if (a.streak++ === 0) {
          a.streakStart = fr.time;
          a.streakDb = -Infinity;
        }
        a.streakDb = Math.max(a.streakDb, f1Db);
        // A lone fundamental must last: a knock is past its peak by the time a tone has just filled the window.
        const lasting = a.streak >= SOLO_FRAMES && f1Db >= a.streakDb - SOLO_SAG_DB;
        if (pass === 2 || lasting) this.latch(a, fr, doubt);
      } else {
        a.streak = 0;
      }
      if (!a.latched && this.opts.presence && this.presentAnew(a, fr)) this.latch(a, fr, false);
      trace?.({ time: fr.time, midi: a.midi, present, fresh, struck: struck > 0, vetoed, blocked, streak: a.streak, latched: a.latched });
    }
    if (chord || lenientSingles) this.followStrike(fr, stirring, top);
    if (this.armed.every((a) => a.latched && a.silent === 0 && !this.awaitsItsTurn(a, fr))) {
      this.roundDone = true;
      this.pendingComplete = true;
    }
  }

  /** The presence test (see `DetectorOptions.presence`); call once per frame while the note is not latched. */
  private presentAnew(a: ArmedNote, fr: FrameRecord): boolean {
    const { presenceRiseDb, presenceRangeDb, presenceFrames } = this.opts;
    const view = a.views[0];
    const ev = this.evaluate(view, fr);
    // Partials that keys struck for the last few rounds also have may still ring from those strikes.
    let own = a.own[0] & view.usable & view.strong;
    for (const c of this.consumed) {
      if (c.midi === a.midi || fr.time - c.start >= PRESENCE_RING_SECONDS) continue;
      for (let k = 0; k < view.lo.length; k++) {
        if (own & (1 << k) && this.partialNumber(Math.sqrt(view.lo[k] * view.hi[k]), c.midi, 1, 8) > 0) own &= ~(1 << k);
      }
    }
    // Its level, from the partials only this key has: the fundamental, or for bass keys (whose low
    // partials small loudspeakers and microphones lose) the strongest of its first six.
    let level = own & ev.present & 1 ? ev.db[0] : -Infinity;
    if (view.f0 < PRESENCE_BASS_HZ) for (let k = 1; k < 6; k++) if (own & ev.present & (1 << k)) level = Math.max(level, ev.db[k]);
    const pattern = !(ev.present & 1) && this.hasPattern(view, ev.present) && popcount(own & ev.present) >= 2;
    // The same key struck for an earlier round still rings: only the strike test can tell a new strike.
    const recent = this.consumed.some((c) => c.midi === a.midi && fr.time - c.start < PRESENCE_HOLDOFF_SECONDS);
    const loudest = this.loudest(fr, view.band);
    let on =
      // A key whose fundamental another expected note has is left to the strike test.
      (own & 1) !== 0 &&
      !recent &&
      fr.time > this.blockedUntil(view) &&
      fr.time > a.vetoedUntil &&
      (this.hasFundamental(view, ev.present, true) || pattern) &&
      (!(ev.present & 1) || Math.abs(cents(ev.f1 / (view.f0 * ratioOf(this.tuning)))) <= PRESENCE_CENTS) &&
      level >= loudest - presenceRangeDb &&
      !this.cluttered(fr) &&
      !this.lowerSounding(view, fr, level);
    // A run starts with a strike: something rose sharply just now (a resonance that builds up slowly does not).
    if (on && a.presRun === 0) {
      let risen = -Infinity;
      for (const b of fr.bands) risen = Math.max(risen, b.top);
      on = risen >= loudest - PRESENCE_ONSET_RANGE_DB;
    }
    if (!on) {
      if (a.presRun > 0) {
        a.presBefore = Math.max(a.presBefore, a.presPeak, ...a.presPend);
        a.presPend.length = 0;
      }
      a.presRun = 0;
      a.presPend.push(level);
      if (a.presPend.length > PRESENCE_ONSET_FRAMES) a.presBefore = Math.max(a.presBefore, a.presPend.shift()!);
      a.presSeen = true;
      return false;
    }
    if (a.presRun++ === 0) {
      // The frames just before the run hold the build-up of the strike itself, not what came before it.
      a.presPeak = -Infinity;
      a.presPend.length = 0;
    }
    a.presPeak = Math.max(a.presPeak, level);
    return (
      a.presSeen &&
      a.presRun >= presenceFrames &&
      a.presPeak >= a.presBefore + presenceRiseDb &&
      level >= a.presPeak - PRESENCE_SAG_DB
    );
  }

  /**
   * Does something loud sound that neither the expected notes nor the keys struck for the last few
   * rounds explain? Then a note's mere presence proves little (a wrong key's partials and the
   * resonances it excites land on all sorts of pitches): only the strike test may decide.
   */
  private cluttered(fr: FrameRecord): boolean {
    const r = this.round;
    if (r.clutterSeq === fr.seq) return r.clutter;
    const peaks = fr.bands[1];
    const tune = ratioOf(this.tuning);
    const top = this.loudest(fr, 1);
    let clutter = false;
    for (let i = 0; i < peaks.count && !clutter; i++) {
      const f = peaks.freq[i];
      if (f < FOREIGN_MIN_HZ || f > FOREIGN_MAX_HZ || peaks.db[i] < top - PRESENCE_CLUTTER_DB) continue;
      if (r.armed.some((a) => this.isPartialOf(f, a.midi, tune, 24))) continue;
      if (this.consumed.some((c) => fr.time - c.start < PRESENCE_RING_SECONDS && this.isPartialOf(f, c.midi, tune, 24))) continue;
      clutter = true;
    }
    r.clutterSeq = fr.seq;
    r.clutter = clutter;
    return clutter;
  }

  /** Loudest peak of the frame in a window. */
  private loudest(fr: FrameRecord, band: number): number {
    const peaks = fr.bands[band];
    let top = -Infinity;
    for (let i = 0; i < peaks.count; i++) if (peaks.db[i] > top) top = peaks.db[i];
    return top;
  }

  /**
   * Does a key below that has this key's fundamental among its partials sound (and no expected note
   * explains it)? Its own fundamental may be lost to a small microphone, so its other partials
   * between and around the target's testify as well: the fundamental alone, or two of the others.
   */
  private lowerSounding(view: NoteView, fr: FrameRecord, level: number): boolean {
    const peaks = fr.bands[view.band];
    const band = this.bands[view.band];
    const f0 = view.f0 * ratioOf(this.tuning);
    const maxHz = (band.bins - FLOOR_HALF_WIDTH) * band.binHz;
    for (let d = 2; d <= 6; d++) {
      if (f0 / d < 25) break;
      let witnesses = 0;
      for (let j = 1; j <= 2 * d + 1; j++) {
        if (j % d === 0) continue;
        const f = (f0 * j) / d;
        if (f * ratioOf(40) > maxHz) break;
        const p = this.findPeak(peaks, f * ratioOf(-40), f * ratioOf(40));
        if (p < 0 || peaks.db[p] < level - PRESENCE_LOWER_RANGE_DB || this.explained(peaks.freq[p], view, band, fr.time)) continue;
        witnesses += j === 1 ? 2 : 1;
        if (witnesses >= 2) return true;
      }
    }
    return false;
  }

  private latch(a: ArmedNote, fr: FrameRecord, doubt: boolean): void {
    if (a.streak === 0) a.streakStart = fr.time;
    a.latched = true;
    a.silent = 0;
    a.doubt = doubt;
    a.latchedAt = fr.time;
    this.pendingHits.push(a.expected);
  }

  /** Progressive leniency — see LENIENT_RANGE_DB. `stirring`: some armed note shows a strike in this frame. */
  private followStrike(fr: FrameRecord, stirring: boolean, top: number): void {
    if (stirring) {
      if (this.round.strikeSince < 0) {
        this.round.strikeSince = fr.seq;
        this.round.strikeForeign = false;
        for (const a of this.armed) a.objected = false;
      }
      this.round.strikeQuiet = 0;
    } else if (this.round.strikeSince >= 0 && ++this.round.strikeQuiet >= STRIKE_GAP_FRAMES) {
      // The strike is over. Whoever is still missing although the others are in gets a gentler hearing next time.
      const verified = this.armed.filter((a) => a.latched).length;
      if (!this.round.strikeForeign && (this.armed.length === 1 || verified * 2 >= this.armed.length)) {
        for (const a of this.armed) if (!a.latched && !a.objected) a.tries++;
      }
      this.round.strikeSince = -1;
    }
    if (this.round.strikeSince < 0 || this.round.strikeForeign) return;
    if (this.armed.every((a) => a.latched)) return;
    if (this.foreignTone(fr, top)) {
      this.round.strikeForeign = true;
      return;
    }
    if (fr.seq - this.round.strikeSince < 2) return;
    for (const a of this.armed) {
      if (a.latched || a.objected || !a.sounds || fr.time <= a.vetoedUntil) continue;
      // A note without partials of its own is accepted along with the notes that cover it anyway
      // (see `ownEvidence`): when its own earlier, louder strike still rings, nothing of it can rise.
      if (a.tries < 1 && !a.views.every((v, i) => (a.own[i] & v.usable & v.strong) === 0)) continue;
      if (this.armed.every((b) => b === a || b.latched)) this.latch(a, fr, false);
    }
  }

  /** Is there a strong new tone that no armed note (nor a strike just used by an earlier round) can explain? */
  private foreignTone(fr: FrameRecord, top: number): boolean {
    const band = this.bands[1];
    const peaks = fr.bands[1];
    const tune = ratioOf(this.tuning);
    const horizon = fr.time - band.staleAfter;
    for (let i = 0; i < peaks.count; i++) {
      const f = peaks.freq[i];
      if (f < FOREIGN_MIN_HZ || f > FOREIGN_MAX_HZ) continue;
      if (peaks.rise[i] < this.opts.riseDb || peaks.db[i] < top - FOREIGN_RANGE_DB) continue;
      if (this.armed.some((a) => this.isPartialOf(f, a.midi, tune, 40))) continue;
      if (this.consumed.some((c) => c.start >= horizon && this.isPartialOf(f, c.midi, tune, 40))) continue;
      return true;
    }
    return false;
  }

  /**
   * A doubtful note at the top of a chord that is being rolled upwards has not had its turn yet
   * when the notes below it latch: wait (briefly) until it shows a strike after them.
   */
  private awaitsItsTurn(a: ArmedNote, fr: FrameRecord): boolean {
    if (!a.doubt || Number.isNaN(a.stirAt)) return false;
    let below = -Infinity;
    for (const b of this.armed) if (b !== a && !b.doubt && b.midi < a.midi && b.stirAt > below) below = b.stirAt;
    return below - a.stirAt > ROLL_GAP_SECONDS && a.freshAt < below + 0.02 && fr.time < below + ROLL_WAIT_SECONDS;
  }

  /* ───────────────────────── display helpers ───────────────────────── */

  private updateHeard(fr: FrameRecord): void {
    const found: { midi: number; db: number; f1: number }[] = [];
    let top = -Infinity;
    for (let midi = LOWEST_MIDI; midi <= HIGHEST_MIDI; midi++) {
      const view = this.views[midi][0];
      const ev = this.evaluate(view, fr);
      if (!(ev.present & 1) || !this.sounding(view, ev)) continue;
      const { f1, f1Db } = ev;
      // A harmonic of a lower note is not a note of its own, unless it sticks out among that note's partials.
      const peaks = fr.bands[view.band];
      const harmonic = found.some((lower) => {
        const k = Math.round(f1 / lower.f1);
        if (k < 2 || k > 10 || Math.abs(cents(f1 / (k * lower.f1))) > 50) return false;
        let around = -Infinity;
        for (const j of [k - 1, k + 1]) {
          const p = this.findPeak(peaks, j * lower.f1 * ratioOf(-40), j * lower.f1 * ratioOf(40));
          if (p >= 0 && peaks.db[p] > around) around = peaks.db[p];
        }
        return f1Db < (around > -Infinity ? around : lower.db) + 3;
      });
      if (harmonic) continue;
      found.push({ midi, db: f1Db, f1 });
      if (f1Db > top) top = f1Db;
    }
    const now = found
      .filter((f) => f.db >= top - 30)
      .sort((x, y) => y.db - x.db)
      .slice(0, 8)
      .map((f) => f.midi)
      .sort((x, y) => x - y);
    // Onsets throw up stray peaks for a frame or two: show only what two successive looks agree on.
    this.heard = now.filter((m) => this.heardBefore.includes(m));
    this.heardBefore = now;
  }

  private meter(samples: Float32Array): number {
    const n = Math.min(samples.length, 2 * this.hop * this.decimation);
    let sum = 0;
    for (let i = samples.length - n; i < samples.length; i++) sum += samples[i] * samples[i];
    const db = 10 * Math.log10(sum / n + 1e-12);
    return Math.min(1, Math.max(0, (db + 60) / 50));
  }
}
