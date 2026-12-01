import { resumeAudio } from '../audio/context';
import { MicInput } from '../audio/micInput';
import { getPiano } from '../audio/piano';
import { PracticeSession } from '../engine/session';
import { KeySource } from '../input/keySource';
import { MidiInput } from '../input/midiInput';
import { listSongs, openSong, type OpenedSong } from '../songs/library';
import { clearProgress, getProgress, loadSettings, recordRun, saveLastStep, saveSettings } from '../store';
import type { LoopRange, NoteEvent, RunSummary, SessionState, Song, Step } from '../types';
import { StatusChips } from './chips';
import { h, isEditable, setText, type Screen } from './dom';
import { errorMessage, handName, noteName } from './format';
import { icon } from './icons';
import { Keyboard } from './keyboard';
import { hintCard, inputCard, loopPassCard, noticeCard, Overlays, resultCard, resumeCard, stuckCard } from './overlays';
import { dismissHint, isHintDismissed } from './prefs';
import { Progress } from './progress';
import { Roll } from './roll';
import { segmented } from './segmented';
import { SettingsPopover } from './settingsPopover';
import { Toolbar } from './toolbar';

type ViewMode = 'sheet' | 'roll';

const APP_NAME = 'Learn Piano';
const SHEET_REFRESH_DELAY = 200;
const STATS_INTERVAL = 500;
const LOOP_CARD_MS = 2600;
/** Wait mode with the microphone: this long on one step while the player is audibly playing, and the skip is offered. */
const STUCK_MS = 5000;
const STUCK_RECHECK_MS = 1000;
/** A jump of the microphone level by this much, to at least `STRIKE_LEVEL`, is somebody striking keys. */
const STRIKE_RISE = 0.1;
const STRIKE_LEVEL = 0.3;
/** The strike that completed the previous step can still show in the meter this long into the next one. */
const STRIKE_GRACE_MS = 300;

/** The "cannot hear your piano" card was closed; it stays away until the page is reloaded. */
let inputNoticeDismissed = false;

/** Inclusive step indices covered by a measure range (first occurrence, matching the engine). */
function loopSteps(song: Song, loop: LoopRange | null): { first: number; last: number } | null {
  if (!loop) return null;
  const inRange = (step: Step) => step.measure >= loop.fromMeasure && step.measure <= loop.toMeasure;
  const first = song.steps.findIndex(inRange);
  if (first < 0) return null;
  let last = first;
  while (last + 1 < song.steps.length && inRange(song.steps[last + 1])) last++;
  return { first, last };
}

export function mountPractice(root: HTMLElement, songId: string): Screen {
  /** Run in reverse order on dispose. */
  const cleanups: Array<() => void> = [];
  let disposed = false;
  let settings = loadSettings();

  const title = h('h1', { class: 'topbar__title' }, 'Opening song…');
  const composer = h('p', { class: 'topbar__composer' });
  const topbarEnd = h('div', { class: 'topbar__end' });
  const topbar = h(
    'header',
    { class: 'topbar' },
    h('a', { class: 'icon-btn', href: '#/', 'aria-label': 'Back to library', title: 'Back to library' }, icon('back')),
    h('div', { class: 'topbar__heading' }, title, composer),
    topbarEnd,
  );
  const controls = h('div', { class: 'practice__controls' });
  const sheetHost = h('div', { class: 'sheet' });
  const message = h(
    'div',
    { class: 'stage__message', role: 'status' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    'Opening song…',
  );
  const stage = h('main', { class: 'stage', 'data-view': 'sheet' }, sheetHost, message);
  const keyboardSlot = h('div', { class: 'practice__keyboard' });
  const announcer = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const screen = h('div', { class: 'practice' }, topbar, controls, stage, keyboardSlot, announcer);
  root.append(screen);

  void open();

  return {
    dispose() {
      disposed = true;
      for (const cleanup of cleanups.reverse()) cleanup();
      screen.remove();
      document.title = APP_NAME;
    },
  };

  async function open(): Promise<void> {
    try {
      const meta = (await listSongs()).find((song) => song.id === songId);
      if (disposed) return;
      if (!meta) {
        showFailure('This song is not in your library.', false);
        return;
      }
      setText(title, meta.title);
      const opened = await openSong(meta, sheetHost, settings.sheetLayout);
      if (disposed) {
        opened.dispose();
        return;
      }
      message.remove();
      start(opened);
    } catch (err) {
      if (!disposed) showFailure(`Could not open this song. ${errorMessage(err)}`, true);
    }
  }

  function showFailure(text: string, canRetry: boolean): void {
    setText(title, 'Song unavailable');
    message.className = 'stage__message stage__message--error';
    message.replaceChildren(
      h('p', null, text),
      h(
        'div',
        { class: 'stage__actions' },
        canRetry
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn btn--primary',
                onClick: () => {
                  message.className = 'stage__message';
                  message.replaceChildren(h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Opening song…');
                  void open();
                },
              },
              'Try again',
            )
          : null,
        h('a', { class: 'btn', href: '#/' }, 'Back to library'),
      ),
    );
  }

  function start(opened: OpenedSong): void {
    const { song, sheet } = opened;
    cleanups.push(() => opened.dispose());
    document.title = `${song.title} · ${APP_NAME}`;
    setText(title, song.title);
    setText(composer, song.composer ?? '');

    const piano = getPiano();
    const virtual = new KeySource('virtual');
    const midi = new MidiInput();
    const mic = new MicInput();
    const applyOctaves = (on: boolean) => {
      virtual.octaves = on;
      midi.octaves = on;
      mic.setOctaves(on);
    };
    applyOctaves(settings.octaveTolerance);
    mic.setSensitivity(settings.micSensitivity);
    const session = new PracticeSession(song, {
      piano,
      sources: [virtual, midi, mic],
      initial: { mode: settings.mode, hands: settings.hands, speed: settings.speed, loop: null },
    });
    cleanups.push(() => session.dispose());

    /* ───────────── components ───────────── */

    const keyboard = new Keyboard({
      noteOn(note, velocity) {
        virtual.noteOn(note, velocity);
        piano.noteOn(note, velocity);
      },
      noteOff(note) {
        virtual.noteOff(note);
        piano.noteOff(note);
      },
    });
    keyboard.setRange(song.minMidi, song.maxMidi);
    keyboard.setShowNames(settings.showNoteNames);
    keyboardSlot.append(keyboard.el);
    cleanups.push(() => keyboard.dispose());

    const roll = new Roll(keyboard);
    roll.setSong(song);
    stage.append(roll.el);
    cleanups.push(() => roll.dispose());

    const overlays = new Overlays();
    // Floats over the stage: appearing in the layout would move controls under the user's finger.
    const loadingBadge = h(
      'div',
      { class: 'stage__loading', role: 'status', hidden: true },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      'Loading piano sound…',
    );
    stage.append(overlays.el, loadingBadge);
    cleanups.push(() => overlays.dispose());

    const hasBothViews = song.hasSheet && sheet !== null;
    let view: ViewMode = hasBothViews ? settings.view : 'roll';
    let sheetStale = false;

    const toolbar = new Toolbar({
      measureCount: song.measureCount,
      currentMeasure: () => session.currentStep?.measure ?? 1,
      onToggle: () => void togglePlay(),
      onRestart: restart,
      onSkip: skip,
      onMode(mode) {
        recordUnfinishedRun();
        session.setMode(mode);
        settings = saveSettings({ mode });
      },
      onHands(hands) {
        recordUnfinishedRun();
        session.setHands(hands);
        settings = saveSettings({ hands });
      },
      onSpeed(speed, commit) {
        session.setSpeed(speed);
        if (commit) settings = saveSettings({ speed });
      },
      onLoop(loop) {
        recordUnfinishedRun();
        overlays.remove('resume');
        session.setLoop(loop);
      },
    });
    const progress = new Progress((index) => {
      overlays.remove('resume');
      overlays.remove('result');
      session.seekStep(index);
    });
    controls.append(toolbar.el, progress.el);

    const chips = new StatusChips({
      onMicToggle: () => void toggleMic(),
      onMidiConnect: () => void startMidi(),
    });
    const popover = new SettingsPopover({
      settings,
      hasSheet: hasBothViews,
      onSheetLayout(layout) {
        settings = saveSettings({ sheetLayout: layout });
        void sheet?.setLayout(layout).then(() => {
          if (!disposed) sheet.showStep(session.currentStep);
        });
      },
      onShowNoteNames(show) {
        settings = saveSettings({ showNoteNames: show });
        keyboard.setShowNames(show);
      },
      onMidiSound(on) {
        settings = saveSettings({ midiSound: on });
      },
      onOctaveTolerance(on) {
        settings = saveSettings({ octaveTolerance: on });
        applyOctaves(on);
        // The current step was armed under the old rule.
        session.rearm();
      },
      onMicSensitivity(level) {
        settings = saveSettings({ micSensitivity: level });
        mic.setSensitivity(level);
      },
      onResetProgress() {
        clearProgress(song.id);
        overlays.remove('resume');
      },
    });
    topbarEnd.append(chips.el, popover.el);
    cleanups.push(() => popover.dispose());

    if (hasBothViews) {
      const viewToggle = segmented<ViewMode>({
        label: 'View',
        value: view,
        options: [
          { value: 'sheet', label: 'Sheet', title: 'Sheet music' },
          { value: 'roll', label: 'Roll', title: 'Falling notes' },
        ],
        onChange(next) {
          settings = saveSettings({ view: next });
          applyView(next);
        },
      });
      viewToggle.el.classList.add('view-toggle');
      // Lives in the top bar where there is room, and joins the toolbar rows on narrow phones.
      const roomy = window.matchMedia('(min-width: 600px)');
      const place = () => (roomy.matches ? popover.el.before(viewToggle.el) : toolbar.el.append(viewToggle.el));
      roomy.addEventListener('change', place);
      cleanups.push(() => roomy.removeEventListener('change', place));
      place();
    }

    /* ───────────── session → UI ───────────── */

    let expected: NoteEvent[] = [];
    let shownLoop: string | null = null;
    let wasPlaying = false;
    let wasListening = false;
    /** The current run already went into the store (finished, or saved when the player moved on). */
    let runRecorded = false;

    function renderExpected(): void {
      const state = session.state;
      // During playback the sounding keys light up instead; "next" would only flicker ahead of them.
      const visible = state.finished || (state.mode === 'listen' && state.playing) ? [] : expected;
      keyboard.setExpected(visible);
      setText(
        announcer,
        state.mode === 'wait' && visible.length
          ? `Next: ${visible.map((n) => `${noteName(n.midi)} ${handName(n.hand)}`).join(', ')}`
          : '',
      );
    }

    function renderStats(state: SessionState): void {
      progress.update({
        stepIndex: state.stepIndex,
        stepCount: state.stepCount,
        measure: session.currentStep?.measure ?? 1,
        measureCount: song.measureCount,
        finished: state.finished,
        accuracy: state.mode === 'wait' && state.completedSteps > 0 ? session.summary().accuracy : null,
        elapsed: state.elapsed,
      });
    }

    function renderState(state: SessionState): void {
      toolbar.update(state);
      renderStats(state);
      const loopKey = state.loop ? `${state.loop.fromMeasure}-${state.loop.toMeasure}` : '';
      if (loopKey !== shownLoop) {
        shownLoop = loopKey;
        progress.setLoop(loopSteps(song, state.loop));
      }
      const listening = state.mode === 'listen' && state.playing;
      roll.setHands(state.hands);
      roll.setTransport(listening, state.speed);
      if (wasListening && !listening) keyboard.clearSounding();
      if (state.completedSteps === 0 && !state.finished) runRecorded = false;
      if (state.playing && !wasPlaying) {
        overlays.remove('resume');
        overlays.remove('result');
      }
      if (wasPlaying && !state.playing) persistPosition();
      if (wasPlaying !== state.playing) watchForStall();
      wasPlaying = state.playing;
      wasListening = listening;
      renderExpected();
      renderInputNotice();
    }

    function renderStep(step: Step | null, notes: NoteEvent[]): void {
      expected = notes;
      sheet?.showStep(step);
      if (step) roll.setStep(step);
      keyboard.reveal(notes);
      renderExpected();
      watchForStall();
    }

    /* ───────────── stalled on a note the microphone does not recognise ───────────── */

    let stallTimer = 0;
    let watchedSince = 0;
    let lastLevel = 0;
    let strikeHeard = false;

    /** Restarts the watch: called whenever the step, the playing state or the microphone changes. */
    function watchForStall(): void {
      window.clearTimeout(stallTimer);
      overlays.remove('stuck');
      strikeHeard = false;
      watchedSince = performance.now();
      const state = session.state;
      if (state.mode === 'wait' && state.playing && mic.active) stallTimer = window.setTimeout(checkStall, STUCK_MS);
    }

    function checkStall(): void {
      // Without a strike the player is thinking or away, and nothing was missed.
      if (strikeHeard) overlays.show('stuck', stuckCard(skip));
      else stallTimer = window.setTimeout(checkStall, STUCK_RECHECK_MS);
    }
    cleanups.push(() => window.clearTimeout(stallTimer));

    cleanups.push(
      session.on('state', renderState),
      session.on('step', ({ step, expected: notes }) => renderStep(step, notes)),
      session.on('hit', ({ midi: note }) => keyboard.flash(note, 'hit')),
      session.on('wrong', ({ midi: note }) => keyboard.flash(note, 'wrong')),
      session.on('sound', ({ midi: note, hand, on }) => keyboard.setSounding(note, hand, on)),
      session.on('finished', onFinished),
    );

    const statsTimer = window.setInterval(() => {
      if (session.state.playing) renderStats(session.state);
    }, STATS_INTERVAL);
    cleanups.push(() => window.clearInterval(statsTimer));

    /* ───────────── progress persistence ───────────── */

    function persistPosition(): void {
      const state = session.state;
      saveLastStep(song.id, state.finished ? 0 : state.stepIndex);
    }

    function store(summary: RunSummary): void {
      const state = session.state;
      const range = loopSteps(song, summary.loop);
      // A loop only counts towards "how far did I get" when it starts at the beginning of the song.
      const reached = range
        ? range.first === 0 && summary.completed
          ? (range.last + 1) / state.stepCount
          : 0
        : summary.completed
          ? 1
          : state.stepIndex / state.stepCount;
      recordRun(summary, { furthest: reached, lastStep: summary.completed && !range ? 0 : state.stepIndex });
    }

    /** Keeps the practice done so far when the player restarts, reconfigures or leaves mid-run. */
    function recordUnfinishedRun(): void {
      const summary = session.summary();
      if (runRecorded || session.state.finished || summary.mode !== 'wait' || summary.steps === 0) return;
      runRecorded = true;
      store(summary);
    }

    function onFinished(summary: RunSummary): void {
      // Skipped all the way to the end: nothing was practised.
      if (summary.steps > 0) store(summary);
      if (summary.loop) {
        overlays.show('result', loopPassCard(summary), LOOP_CARD_MS);
        return;
      }
      runRecorded = true;
      overlays.show(
        'result',
        resultCard(
          summary,
          () => {
            overlays.remove('result');
            session.restart();
            if (!session.state.playing) session.play();
          },
          () => overlays.remove('result'),
        ),
      );
    }

    /* ───────────── transport ───────────── */

    let audioReady: Promise<void> | null = null;
    let starting = false;
    let pausedByPlayer = false;

    /** Unlocks audio output and loads the samples once; never rejects. */
    function ensureAudio(): Promise<void> {
      void resumeAudio().catch(() => {});
      if (!audioReady) {
        loadingBadge.hidden = piano.ready;
        audioReady = piano.load().then(
          () => {
            loadingBadge.hidden = true;
          },
          (err) => {
            loadingBadge.hidden = true;
            showNotice('audio', `The piano sound could not be loaded. ${errorMessage(err)}`);
          },
        );
      }
      return audioReady;
    }

    async function togglePlay(): Promise<void> {
      if (session.state.playing) {
        pausedByPlayer = true;
        session.pause();
        return;
      }
      if (starting) return;
      // Listening without sound would be pointless; in wait mode the player may start right away.
      if (session.state.mode === 'listen' && !piano.ready) {
        starting = true;
        toolbar.setBusy(true);
        await ensureAudio();
        starting = false;
        toolbar.setBusy(false);
        if (disposed) return;
      } else {
        void ensureAudio();
      }
      session.play();
    }

    function restart(): void {
      recordUnfinishedRun();
      overlays.remove('result');
      overlays.remove('resume');
      pausedByPlayer = false;
      session.restart();
    }

    function skip(): void {
      overlays.remove('resume');
      session.skipStep();
    }

    function stepBack(): void {
      overlays.remove('resume');
      overlays.remove('result');
      session.stepBack();
    }

    // Wait mode needs no Play: it starts with the first key the player presses (which then counts) or
    // when the microphone comes on, unless they paused it themselves.
    const startWaiting = () => {
      const state = session.state;
      if (state.mode !== 'wait' || state.playing || state.finished || pausedByPlayer) return;
      void ensureAudio();
      session.play();
    };
    virtual.onBeforeNoteOn = startWaiting;
    midi.onBeforeNoteOn = startWaiting;

    function showNotice(key: string, text: string): void {
      overlays.show(
        key,
        noticeCard(text, () => overlays.remove(key)),
      );
    }

    /* ───────────── inputs ───────────── */

    let micStarting = false;
    let micAutoStart = settings.micEnabled && MicInput.supported;

    async function startMic(): Promise<void> {
      if (micStarting || mic.active) return;
      micStarting = true;
      chips.setMic('pending');
      overlays.remove('mic');
      try {
        await mic.start();
        if (disposed) return;
        settings = saveSettings({ micEnabled: true });
        chips.setMic('on');
        startWaiting();
        watchForStall();
      } catch (err) {
        if (disposed) return;
        settings = saveSettings({ micEnabled: false });
        chips.setMic('off');
        showNotice('mic', errorMessage(err));
      } finally {
        micStarting = false;
        if (!disposed) renderInputNotice();
      }
    }

    /** Says so when, in wait mode, neither the microphone nor a MIDI keyboard is listening. */
    function renderInputNotice(): void {
      const deaf = session.state.mode === 'wait' && !mic.active && !midi.active;
      // Not on top of the first-visit hint (which says the same), nor while the microphone is about to start.
      if (!deaf || micStarting || micAutoStart || inputNoticeDismissed || overlays.has('hint')) {
        overlays.remove('input');
        return;
      }
      if (overlays.has('input')) return;
      overlays.show(
        'input',
        inputCard({
          mic: MicInput.supported,
          midi: MidiInput.supported,
          onMic: () => void toggleMic(),
          onDismiss() {
            inputNoticeDismissed = true;
            overlays.remove('input');
          },
        }),
      );
    }

    async function toggleMic(): Promise<void> {
      micAutoStart = false;
      if (micStarting) return;
      if (!mic.active) {
        void ensureAudio();
        await startMic();
        return;
      }
      mic.stop();
      settings = saveSettings({ micEnabled: false });
      chips.setMic('off');
      keyboard.setHeard([]);
      renderInputNotice();
      watchForStall();
    }

    chips.setMic(MicInput.supported ? 'off' : 'unsupported');
    cleanups.push(
      mic.on('level', ({ level }) => {
        chips.setMicLevel(level);
        const struck = level >= STRIKE_LEVEL && level - lastLevel >= STRIKE_RISE;
        if (struck && performance.now() - watchedSince > STRIKE_GRACE_MS) strikeHeard = true;
        lastLevel = level;
      }),
      mic.on('heard', ({ notes }) => keyboard.setHeard(notes)),
      mic.on('status', ({ active, error }) => {
        if (micStarting) return;
        chips.setMic(active ? 'on' : 'off');
        if (!active) keyboard.setHeard([]);
        if (error) showNotice('mic', error);
        renderInputNotice();
        watchForStall();
      }),
      () => mic.stop(),
    );

    function renderMidi(): void {
      const names = midi.deviceNames;
      chips.setMidi(names.length ? 'connected' : 'none', names);
      renderInputNotice();
    }

    async function startMidi(): Promise<void> {
      if (!MidiInput.supported) {
        chips.setMidi('unsupported');
        return;
      }
      chips.setMidi('pending');
      try {
        await midi.start();
        if (!disposed) renderMidi();
      } catch {
        if (!disposed) chips.setMidi('unavailable');
      }
    }

    /** Connects right away only when that cannot raise a permission prompt out of the blue; otherwise the chip offers it. */
    async function prepareMidi(): Promise<void> {
      let permission = 'unknown';
      if (MidiInput.supported) {
        try {
          permission = (await navigator.permissions.query({ name: 'midi' as PermissionName })).state;
        } catch {
          // Browsers that do not know the "midi" permission ask (or not) in requestMIDIAccess itself.
        }
        if (disposed) return;
      }
      if (permission === 'prompt') chips.setMidi('idle');
      else void startMidi();
    }

    cleanups.push(
      midi.on('status', ({ error }) => {
        if (error) chips.setMidi('unavailable');
        else renderMidi();
      }),
      midi.on('noteon', ({ midi: note, velocity }) => {
        keyboard.setHeld(note, true);
        if (settings.midiSound) piano.noteOn(note, velocity);
      }),
      midi.on('noteoff', ({ midi: note }) => {
        keyboard.setHeld(note, false);
        if (settings.midiSound) piano.noteOff(note);
      }),
      () => midi.stop(),
    );
    void prepareMidi();

    /* ───────────── view (sheet / roll) ───────────── */

    function refreshSheet(): void {
      sheetStale = false;
      sheet?.refresh();
      sheet?.showStep(session.currentStep);
    }

    function applyView(next: ViewMode): void {
      view = next;
      stage.dataset.view = next;
      roll.setActive(next === 'roll');
      if (next === 'sheet' && sheetStale) refreshSheet();
    }

    if (sheet) {
      let width = sheetHost.clientWidth;
      let height = sheetHost.clientHeight;
      let timer = 0;
      const observer = new ResizeObserver(() => {
        const { clientWidth, clientHeight } = sheetHost;
        if (!clientWidth || (clientWidth === width && clientHeight === height)) return;
        width = clientWidth;
        height = clientHeight;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (view === 'sheet') refreshSheet();
          else sheetStale = true;
        }, SHEET_REFRESH_DELAY);
      });
      observer.observe(sheetHost);
      cleanups.push(() => {
        observer.disconnect();
        window.clearTimeout(timer);
      });
    }

    /* ───────────── global input ───────────── */

    const events = new AbortController();
    cleanups.push(() => events.abort());
    const { signal } = events;

    // Browsers only start audio from a user gesture, and which event counts differs per input type.
    const onGesture = () => {
      void ensureAudio();
      if (micAutoStart) {
        micAutoStart = false;
        void startMic();
      }
    };

    for (const type of ['pointerdown', 'pointerup', 'keydown'] as const) {
      window.addEventListener(type, onGesture, { signal, capture: true });
    }

    // Space is play/pause, except when the user tabbed to a control and expects Space to press it.
    // (`:focus-visible` can't tell: it also matches a clicked button once any key is typed, and
    // the piano is played on the same keyboard.)
    let tabbing = false;
    let spaceHandled = false;
    window.addEventListener('pointerdown', () => (tabbing = false), { signal, capture: true });
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Tab') tabbing = true;
        if (e.code !== 'Space' || e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
        if (tabbing && (e.target as Element).closest('button, a, [role="slider"]')) return;
        e.preventDefault();
        spaceHandled = true;
        if (!e.repeat) void togglePlay();
      },
      { signal },
    );
    // → skips the step, ← goes back one. A control that uses the arrow keys itself keeps them when the
    // user tabbed to it; after a mere click on it (which leaves the focus there) they belong to the song.
    window.addEventListener(
      'keydown',
      (e) => {
        if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        const target = e.target instanceof Element ? e.target : null;
        if (isEditable(target) || target?.closest('.popover')) return;
        if (tabbing && target?.closest('[role="slider"], [role="radiogroup"]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'ArrowRight') skip();
        else stepBack();
      },
      { signal, capture: true },
    );
    window.addEventListener(
      'keyup',
      (e) => {
        if (e.code !== 'Space' || !spaceHandled) return;
        // Stops the focused button from also "clicking" on key release.
        e.preventDefault();
        spaceHandled = false;
      },
      { signal },
    );

    const onHide = () => {
      if (document.visibilityState === 'hidden') persistPosition();
    };
    document.addEventListener('visibilitychange', onHide, { signal });
    cleanups.push(() => {
      recordUnfinishedRun();
      persistPosition();
    });

    /* ───────────── first render ───────────── */

    applyView(view);
    // The sheet was drawn before the controls took their share of the screen.
    if (view === 'sheet') refreshSheet();
    else sheetStale = true;
    renderState(session.state);
    renderStep(session.currentStep, session.expected);

    const { lastStep } = getProgress(song.id);
    if (lastStep > 0 && lastStep < song.steps.length) {
      overlays.show(
        'resume',
        resumeCard(
          song.steps[lastStep].measure,
          () => {
            overlays.remove('resume');
            session.seekStep(lastStep);
          },
          () => overlays.remove('resume'),
        ),
      );
    }
    if (!isHintDismissed()) {
      overlays.show(
        'hint',
        hintCard(() => {
          dismissHint();
          overlays.remove('hint');
          // The hint just said what the input notice would repeat.
          inputNoticeDismissed = true;
        }),
      );
    }
    renderInputNotice();
  }
}
