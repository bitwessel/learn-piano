import type {
  Cursor,
  IOSMDOptions,
  MusicSheet,
  Note,
  OpenSheetMusicDisplay,
  Staff,
} from 'opensheetmusicdisplay';
import { assembleSong, type StepDraft } from '../songs/assemble';
import type { Hand, NoteEvent, Song, SongMeta, Step } from '../types';

export type SheetLayout = 'horizontal' | 'wrapped';

type Osmd = typeof import('opensheetmusicdisplay');

/** Tempo for scores that give none, in quarter notes per minute. */
const DEFAULT_BPM = 100;
const DEFAULT_INK = '#1b1d21';
const DEFAULT_CURSOR = '#2f7de1';
/** Horizontal layout: where the cursor rests, as a fraction of the visible width. */
const CURSOR_ANCHOR = 0.3;
/** Horizontal layout: a system taller than the container (a phone held sideways) is drawn smaller, down to this scale. */
const MIN_ZOOM = 0.6;
/** Guards the walk through the score against a repeat structure that never ends. */
const MAX_POSITIONS = 500_000;

let osmdModule: Promise<Osmd> | null = null;

/** OpenSheetMusicDisplay is large (≈1.5 MB), so it is fetched as its own chunk when the first sheet opens. */
function loadOsmd(): Promise<Osmd> {
  osmdModule ??= import('opensheetmusicdisplay').then((module) => {
    // The package is a UMD bundle: depending on the bundler its exports arrive directly or under `default`.
    const interop = module as Osmd & { default?: Osmd };
    return interop.OpenSheetMusicDisplay ? interop : interop.default!;
  });
  return osmdModule;
}

/**
 * Renders a MusicXML score with OpenSheetMusicDisplay and derives the playable timeline from it.
 *
 * The container gets one child element that holds the drawing. In the 'horizontal' layout the score is a
 * single endless system and the container scrolls sideways (its overflow is set accordingly); in the
 * 'wrapped' layout the score wraps to the container's width and the nearest vertically scrolling ancestor
 * (or the page) is scrolled to keep the cursor's system in view.
 *
 * Colours come from CSS custom properties on the container, read when the score is drawn and on refresh():
 * `--sheet-ink` for the notation and `--cursor-color` for the cursor.
 */
export class SheetView {
  /**
   * Draws the score into `container`.
   * @param musicXml the text of a MusicXML file, or a Blob of a compressed .mxl (or plain MusicXML) file
   */
  static async create(
    container: HTMLElement,
    musicXml: string | Blob,
    opts: { layout: SheetLayout },
  ): Promise<SheetView> {
    const view = new SheetView(await loadOsmd(), container, musicXml, opts.layout);
    try {
      await view.load();
    } catch (error) {
      view.dispose();
      throw error;
    }
    return view;
  }

  /**
   * Reads a score without drawing it and checks that it can be played: for validating an imported file.
   * @param fallbackTitle the title to report when the file has none
   */
  static async inspect(source: string | Blob, fallbackTitle: string): Promise<{ title: string; composer?: string }> {
    const lib = await loadOsmd();
    const osmd = new lib.OpenSheetMusicDisplay(document.createElement('div'), { autoResize: false });
    try {
      await loadScore(osmd, source, fallbackTitle);
      const title = osmd.Sheet.TitleString?.trim() || fallbackTitle;
      const composer = osmd.Sheet.ComposerString?.trim() || undefined;
      buildTimeline(lib, osmd.Sheet, { id: '', title, format: 'musicxml' });
      return composer ? { title, composer } : { title };
    } finally {
      osmd.destroy();
    }
  }

  private readonly host: HTMLDivElement;
  private osmd: OpenSheetMusicDisplay | null = null;
  private colors = { ink: DEFAULT_INK, cursor: DEFAULT_CURSOR };
  /** Bumped by every load and by dispose(), so that an overtaken load can tell and step aside. */
  private generation = 0;
  private shown: Step | null = null;
  /** How many positions the cursor's iterator is from the start, or -1 when that is unknown (after a render). */
  private cursorIndex = -1;
  /** Size of the container when the score was last drawn. */
  private drawnWidth = 0;
  private drawnHeight = 0;

  private constructor(
    private readonly lib: Osmd,
    private readonly container: HTMLElement,
    private readonly source: string | Blob,
    private layout: SheetLayout,
  ) {
    this.host = document.createElement('div');
    this.host.className = 'sheet-host';
    container.append(this.host);
  }

  /**
   * Walks the score in playing order (repeats and endings unrolled) and returns it as a Song:
   * one Step per moment at which at least one note is struck.
   *
   * Hands: in a score with two staves the upper one is the right hand and the lower one the left; a single
   * staff is all right hand. With more than two staves, the last instrument that has several staves is taken
   * as the piano (upper staff right, the others left) and the other instruments are left out; if no
   * instrument has several staves, the upper half of the staves is the right hand and the lower half the left.
   */
  buildSong(meta: SongMeta): Song {
    return buildTimeline(this.lib, this.requireOsmd().Sheet, meta);
  }

  /** Moves the cursor to the step and scrolls it into view; `null` hides the cursor. */
  showStep(step: Step | null): void {
    this.shown = step;
    const cursor = this.osmd?.cursor;
    if (!cursor) return;
    if (!step || step.cursorIndex === undefined) {
      cursor.hide();
      return;
    }
    this.moveCursorTo(cursor, step.cursorIndex);
    this.scrollToCursor(cursor, true);
  }

  /** Switches between the endless horizontal system and the wrapped page. The score is laid out again. */
  async setLayout(layout: SheetLayout): Promise<void> {
    if (layout === this.layout) return;
    this.layout = layout;
    await this.load();
  }

  /** Call after the container changed size or the theme (the CSS colour variables) changed; redraws only if needed. */
  refresh(): void {
    const osmd = this.osmd;
    if (!osmd) return;
    const colors = this.readColors();
    if (colors.ink !== this.colors.ink || colors.cursor !== this.colors.cursor) {
      // Colours are baked into the notes when the score is read, so a new theme needs a new load.
      void this.load().catch((error) => console.error('Could not redraw the sheet music', error));
      return;
    }
    // The wrapped page depends on the container's width. The endless system only depends on its height,
    // and only while it is, or would have to be, scaled down to fit.
    const { clientWidth, clientHeight } = this.container;
    const stale =
      this.layout === 'wrapped'
        ? clientWidth !== this.drawnWidth
        : clientHeight !== this.drawnHeight && (osmd.Zoom < 1 || this.fittingZoom() < 1);
    if (stale) this.draw(osmd);
    else this.applyLayoutStyles();
    this.restoreCursor();
  }

  dispose(): void {
    this.generation++;
    this.osmd?.destroy();
    this.osmd = null;
    this.host.remove();
    // A newer view may already be using the container: its settings stay.
    if (!this.container.querySelector(':scope > .sheet-host')) {
      delete this.container.dataset.sheetLayout;
      this.container.style.removeProperty('overflow-x');
      this.container.style.removeProperty('overflow-y');
    }
  }

  private requireOsmd(): OpenSheetMusicDisplay {
    if (!this.osmd) throw new Error('The sheet music is not loaded.');
    return this.osmd;
  }

  private async load(): Promise<void> {
    const generation = ++this.generation;
    this.colors = this.readColors();
    this.applyLayoutStyles();

    const options: IOSMDOptions = {
      backend: 'svg',
      autoResize: false,
      followCursor: false,
      drawTitle: false,
      drawSubtitle: false,
      drawComposer: false,
      drawLyricist: false,
      drawCredits: false,
      drawPartNames: false,
      drawPartAbbreviations: false,
      useXMLMeasureNumbers: false,
      measureNumberInterval: 1,
      onRender: () => this.muteMeasureNumbers(),
      renderSingleHorizontalStaffline: this.layout === 'horizontal',
      defaultColorMusic: this.colors.ink,
      cursorsOptions: [{ type: this.lib.CursorType.Standard, color: this.colors.cursor, alpha: 0.45, follow: false }],
    };
    const osmd = new this.lib.OpenSheetMusicDisplay(this.host, options);
    const rules = osmd.EngravingRules;
    rules.PageTopMargin = 2;
    rules.PageBottomMargin = 2;
    rules.PageLeftMargin = 1.5;
    rules.PageRightMargin = 1.5;
    rules.MeasureNumberLabelHeight = 1.2;
    rules.RenderMeasureNumbersForImplicitMeasures = true;

    try {
      await loadScore(osmd, this.source);
    } catch (error) {
      osmd.destroy();
      throw error;
    }
    if (generation !== this.generation) {
      osmd.destroy();
      return;
    }
    // Label every measure with its position in the score, a pickup bar included: the number the app uses
    // (Step.measure, loop ranges). OSMD would count a pickup bar as 0.
    osmd.Sheet.SourceMeasures.forEach((measure, index) => (measure.MeasureNumber = index + 1));
    const first = this.osmd === null;
    this.osmd?.destroy();
    this.osmd = osmd;
    this.draw(osmd);
    // The container may still be scrolled to where the previous song was left.
    if (first) this.container.scrollTo(0, 0);
    this.restoreCursor();
  }

  private draw(osmd: OpenSheetMusicDisplay): void {
    this.applyLayoutStyles();
    osmd.Zoom = 1;
    osmd.render();
    const zoom = this.fittingZoom();
    if (zoom < 1) {
      osmd.Zoom = zoom;
      osmd.render();
    }
    this.drawnWidth = this.container.clientWidth;
    this.drawnHeight = this.container.clientHeight;
    // render() makes new cursors, so the old iterator position is gone.
    this.cursorIndex = -1;
  }

  /** Measure numbers sit where fingerings do and look the same; drawn fainter they read as a ruler, not as fingers. */
  private muteMeasureNumbers(): void {
    for (const label of this.host.querySelectorAll('.osmd-measure-number')) label.setAttribute('opacity', '0.55');
  }

  private restoreCursor(): void {
    const cursor = this.osmd?.cursor;
    if (!cursor || !this.shown || this.shown.cursorIndex === undefined) return;
    this.moveCursorTo(cursor, this.shown.cursorIndex);
    this.scrollToCursor(cursor, false);
  }

  /**
   * Puts the cursor on the given iterator position. The iterator is advanced without touching the page and
   * the cursor is drawn once at the end, so a jump over hundreds of positions costs one layout update.
   * (It advances with moveToNext(), like buildTimeline(): cursor.next() would skip hidden notes.)
   */
  private moveCursorTo(cursor: Cursor, target: number): void {
    if (this.cursorIndex < 0 || target < this.cursorIndex || !cursor.Iterator) {
      cursor.resetIterator();
      this.cursorIndex = 0;
    }
    const iterator = cursor.Iterator;
    while (this.cursorIndex < target && !iterator.EndReached) {
      iterator.moveToNext();
      this.cursorIndex++;
    }
    if (cursor.hidden) cursor.show();
    else cursor.update();
  }

  private scrollToCursor(cursor: Cursor, smooth: boolean): void {
    const element = cursor.cursorElement;
    if (!element || cursor.hidden) return;
    const rect = element.getBoundingClientRect();
    const animate = smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (this.layout === 'horizontal') {
      const scroller = this.container;
      const offset = rect.left - scroller.getBoundingClientRect().left - scroller.clientLeft;
      const wanted = scroller.scrollLeft + offset - scroller.clientWidth * CURSOR_ANCHOR;
      const left = Math.max(0, Math.min(wanted, scroller.scrollWidth - scroller.clientWidth));
      const distance = Math.abs(left - scroller.scrollLeft);
      if (distance < 1) return;
      // Gliding across several screens (a restart, a loop jump) would only blur the page.
      scroller.scrollTo({ left, behavior: animate && distance < scroller.clientWidth * 1.5 ? 'smooth' : 'auto' });
      return;
    }

    const scroller = verticalScroller(this.container);
    const isPage = scroller === document.scrollingElement;
    const viewTop = isPage ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
    const viewHeight = isPage ? window.innerHeight : scroller.clientHeight;
    const margin = Math.min(32, viewHeight * 0.1);
    const top = rect.top - viewTop;
    if (top >= margin && top + rect.height <= viewHeight - margin) return;
    const wanted = scroller.scrollTop + top - margin;
    const target = Math.max(0, Math.min(wanted, scroller.scrollHeight - viewHeight));
    const distance = Math.abs(target - scroller.scrollTop);
    if (distance < 1) return;
    scroller.scrollTo({ top: target, behavior: animate && distance < viewHeight * 1.5 ? 'smooth' : 'auto' });
  }

  /** The scale at which the endless system, just drawn at full size, fits the container's height. */
  private fittingZoom(): number {
    const available = this.container.clientHeight;
    const needed = this.host.querySelector('svg')?.getBoundingClientRect().height ?? 0;
    if (this.layout !== 'horizontal' || !available || needed <= available) return 1;
    return Math.max(MIN_ZOOM, Math.floor((available / needed) * 100) / 100);
  }

  private applyLayoutStyles(): void {
    const horizontal = this.layout === 'horizontal';
    this.container.dataset.sheetLayout = this.layout;
    this.container.style.overflowX = horizontal ? 'auto' : 'hidden';
    // Also in the horizontal layout: a container lower than the system must not cut the left hand off.
    this.container.style.overflowY = 'auto';
    // Horizontal: the host wraps the endless system, plus room after the last measure so that the cursor
    // can stay at its anchor until the end of the piece.
    // It is also centred vertically when the container is taller than the system (or placed as the
    // page's `--sheet-align` says).
    this.host.style.width = horizontal ? 'max-content' : '';
    this.host.style.minWidth = horizontal ? '100%' : '';
    this.host.style.minHeight = horizontal ? '100%' : '';
    this.host.style.boxSizing = horizontal ? 'border-box' : '';
    this.host.style.display = horizontal ? 'flex' : '';
    this.host.style.alignItems = horizontal ? 'var(--sheet-align, center)' : '';
    this.host.style.paddingRight = horizontal ? `${Math.round(this.container.clientWidth * (1 - CURSOR_ANCHOR))}px` : '';
  }

  private readColors(): { ink: string; cursor: string } {
    const style = getComputedStyle(this.container);
    return {
      ink: toHexColor(style.getPropertyValue('--sheet-ink'), DEFAULT_INK),
      cursor: toHexColor(style.getPropertyValue('--cursor-color'), DEFAULT_CURSOR),
    };
  }
}

async function loadScore(osmd: OpenSheetMusicDisplay, source: string | Blob, title?: string): Promise<void> {
  try {
    await osmd.load(typeof source === 'string' ? parseXml(source) : source, title);
  } catch (error) {
    throw new Error(`This file could not be read as MusicXML sheet music. ${(error as Error).message ?? ''}`.trim());
  }
  if (!osmd.Sheet?.SourceMeasures?.length) {
    throw new Error('This MusicXML file contains no measures.');
  }
}

/**
 * OSMD takes a string that does not start with an XML declaration for the address of a score and
 * fetches it. Handing it a parsed document leaves no room for that.
 */
function parseXml(text: string): Document {
  const xml = new DOMParser().parseFromString(text.trim(), 'application/xml');
  if (xml.querySelector('parsererror')) throw new Error('It is not valid XML.');
  return xml;
}

function buildTimeline(lib: Osmd, sheet: MusicSheet, meta: SongMeta): Song {
  const hands = assignHands(sheet);
  const iterator = new lib.MusicPartManagerIterator(sheet);
  const drafts: StepDraft[] = [];
  let seconds = 0;
  let firstBpm: number | null = null;

  for (let position = 0; !iterator.EndReached && position < MAX_POSITIONS; position++) {
    const bpm = sheet.HasBPMInfo && iterator.CurrentBpm > 0 ? iterator.CurrentBpm : DEFAULT_BPM;
    firstBpm ??= bpm;
    const secondsPerWhole = 240 / bpm;
    const enrolled = iterator.CurrentEnrolledTimestamp.RealValue;
    const measure = iterator.CurrentMeasureIndex + 1;
    const notes: NoteEvent[] = [];

    for (const entry of iterator.CurrentVoiceEntries ?? []) {
      if (entry.IsGrace) continue;
      for (const note of entry.Notes) {
        const hand = hands.get(note.ParentStaff);
        if (!hand || note.isRest() || note.IsGraceNote || note.IsCueNote) continue;
        const tie = sustainingTie(lib, note);
        // A tied-to note is not struck again: its length is part of the first note of the tie.
        if (tie && tie.StartNote !== note) continue;
        const midi = note.halfTone + 12; // OSMD counts half tones from C0
        if (midi < 21 || midi > 108) continue;
        const length = tie ? tie.Duration.RealValue : note.Length.RealValue;
        notes.push({ midi, hand, start: seconds, duration: length * secondsPerWhole, measure });
      }
    }
    if (notes.length) drafts.push({ time: seconds, measure, notes, cursorIndex: position });

    iterator.moveToNext();
    if (!iterator.EndReached) {
      seconds += (iterator.CurrentEnrolledTimestamp.RealValue - enrolled) * secondsPerWhole;
    }
  }

  return assembleSong(meta, drafts, {
    bpm: Math.round((firstBpm ?? DEFAULT_BPM) * 100) / 100,
    measureCount: sheet.SourceMeasures.length,
    hasSheet: true,
  });
}

/** The tie that holds this note, if any (guitar techniques like hammer-ons are stored as ties too, but strike again). */
function sustainingTie(lib: Osmd, note: Note): Note['NoteTie'] | undefined {
  return note.NoteTies.find((tie) => tie.Type === lib.TieTypes.SIMPLE);
}

/** See SheetView.buildSong() for the rules. Staves without a hand are not part of the timeline. */
function assignHands(sheet: MusicSheet): Map<Staff, Hand> {
  const hands = new Map<Staff, Hand>();
  const staves = sheet.Staves;
  if (staves.length <= 2) {
    staves.forEach((staff, index) => hands.set(staff, index === 0 ? 'R' : 'L'));
    return hands;
  }
  const piano = sheet.Instruments.filter((instrument) => instrument.Staves.length > 1).pop();
  if (piano) {
    piano.Staves.forEach((staff, index) => hands.set(staff, index === 0 ? 'R' : 'L'));
  } else {
    staves.forEach((staff, index) => hands.set(staff, index < Math.ceil(staves.length / 2) ? 'R' : 'L'));
  }
  return hands;
}

/** The element that scrolls the wrapped sheet vertically: the nearest scrolling ancestor, or the page. */
function verticalScroller(start: HTMLElement): Element {
  for (let element: HTMLElement | null = start; element; element = element.parentElement) {
    const overflow = getComputedStyle(element).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight + 1) {
      return element;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * Resolves any CSS colour (a name, rgb(), hsl() …) to the "#rrggbb" form OSMD and VexFlow expect,
 * by letting a canvas paint it.
 */
function toHexColor(value: string, fallback: string): string {
  const color = value.trim();
  if (!color) return fallback;
  if (/^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!context) return fallback;
  context.fillStyle = fallback;
  context.fillStyle = color; // an invalid colour is ignored and leaves the fallback
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}
