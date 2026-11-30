import { importFile, listSongs, removeImported } from '../songs/library';
import { clearProgress, getAllProgress } from '../store';
import type { SongMeta, SongProgress } from '../types';
import { h, prefersReducedMotion, type Screen } from './dom';
import { errorMessage, formatPercent, relativeTime } from './format';
import { icon, logo } from './icons';

const EXTENSIONS = ['.musicxml', '.xml', '.mxl', '.mid', '.midi', '.json'];
const DIFFICULTY = { 1: 'Easy', 2: 'Medium', 3: 'Hard' } as const;
const SKELETON_CARDS = 6;

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
const isSupported = (file: File) => EXTENSIONS.some((ext) => file.name.toLowerCase().endsWith(ext));

function progressSummary(progress: SongProgress | undefined): string[] {
  if (!progress || (!progress.sessions && !progress.furthest)) return [];
  const parts: string[] = [];
  if (progress.completions > 0) parts.push(`Completed ${progress.completions}×`);
  else if (progress.furthest > 0) parts.push(`${formatPercent(progress.furthest)} reached`);
  if (progress.bestAccuracy !== null) parts.push(`Best ${formatPercent(progress.bestAccuracy)}`);
  if (progress.lastPracticed) parts.push(relativeTime(progress.lastPracticed));
  return parts.filter(Boolean);
}

function songCard(meta: SongMeta, progress: SongProgress | undefined, onRemove: (meta: SongMeta) => void): HTMLElement {
  const furthest = progress?.furthest ?? 0;
  const facts = progressSummary(progress);
  const difficulty = meta.difficulty
    ? h(
        'span',
        { class: 'difficulty', 'data-level': meta.difficulty },
        h('span', { class: 'difficulty__dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
        DIFFICULTY[meta.difficulty],
      )
    : null;

  const body = h(
    'div',
    { class: 'song-card__body' },
    h('h3', { class: 'song-card__title' }, h('a', { class: 'song-card__link', href: `#/song/${encodeURIComponent(meta.id)}` }, meta.title)),
    h('p', { class: 'song-card__composer' }, meta.composer ?? (meta.imported ? 'Imported song' : '')),
    h('div', { class: 'song-card__tags' }, difficulty, meta.imported ? h('span', { class: 'tag' }, 'Imported') : null),
  );
  const footer = h(
    'div',
    { class: 'song-card__progress' },
    h(
      'div',
      { class: 'meter', role: 'img', 'aria-label': `Furthest point reached: ${formatPercent(furthest)}` },
      h('span', { class: 'meter__fill', style: `transform: scaleX(${furthest})` }),
    ),
    h('p', { class: 'song-card__facts' }, facts.length ? facts.join(' · ') : 'Not started yet'),
  );
  const card = h('li', { class: 'song-card', 'data-id': meta.id }, body, footer);

  if (meta.imported) {
    const removeButton = h(
      'button',
      { type: 'button', class: 'icon-btn icon-btn--small song-card__remove', 'aria-label': `Remove ${meta.title}`, title: 'Remove', onClick: () => askRemove(true) },
      icon('trash', 16),
    );
    const confirm = h(
      'div',
      { class: 'song-card__confirm', hidden: true },
      h('span', null, 'Remove this song and its progress?'),
      h('button', { type: 'button', class: 'btn btn--danger btn--small', onClick: () => onRemove(meta) }, 'Remove'),
      h('button', { type: 'button', class: 'btn btn--small', onClick: () => askRemove(false) }, 'Cancel'),
    );
    const askRemove = (asking: boolean) => {
      confirm.hidden = !asking;
      footer.hidden = asking;
      (asking ? confirm.querySelector('button') : removeButton)?.focus();
    };
    confirm.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') askRemove(false);
    });
    card.append(removeButton, confirm);
  }
  return card;
}

export function mountLibrary(root: HTMLElement): Screen {
  let disposed = false;
  let dragDepth = 0;
  const events = new AbortController();
  const { signal } = events;

  const fileInput = h('input', {
    type: 'file',
    class: 'sr-only',
    // No `accept` filter: iOS has no type for .musicxml/.mxl and greys those
    // files out in its picker. importFile() rejects unsupported files anyway.
    multiple: true,
    tabindex: -1,
    'aria-hidden': 'true',
    onChange: () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = '';
      void importFiles(files);
    },
  });
  const importLabel = h('span', null, 'Import song');
  const importButton = h(
    'button',
    { type: 'button', class: 'btn btn--primary', onClick: () => fileInput.click() },
    icon('upload', 18),
    importLabel,
  );
  const alerts = h('div', { class: 'library__alerts', role: 'alert' });
  const count = h('span', { class: 'section-title__count' });
  const list = h('ul', { class: 'song-grid' });
  const status = h('div', { class: 'library__status' });
  const dropzone = h(
    'div',
    { class: 'dropzone', hidden: true, 'aria-hidden': 'true' },
    h('div', { class: 'dropzone__panel' }, icon('upload', 28), h('strong', null, 'Drop to import'), h('span', null, 'MusicXML, MXL, MIDI or JSON')),
  );

  const screen = h(
    'div',
    { class: 'library' },
    h(
      'header',
      { class: 'library__header' },
      h('div', { class: 'brand' }, logo(36), h('h1', { class: 'brand__name' }, 'Learn Piano')),
      h('p', { class: 'library__pitch' }, 'Pick a song and play it on your own piano. The music waits for you.'),
      h(
        'div',
        { class: 'library__actions' },
        importButton,
        fileInput,
        h('span', { class: 'library__drop-hint' }, 'or drop a MusicXML or MIDI file anywhere'),
      ),
      alerts,
    ),
    h('main', { class: 'library__main' }, h('h2', { class: 'section-title' }, 'Songs', count), list, status),
    dropzone,
  );
  root.append(screen);
  document.title = 'Learn Piano';

  window.addEventListener(
    'dragenter',
    (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      dropzone.hidden = false;
    },
    { signal },
  );
  window.addEventListener(
    'dragover',
    (e) => {
      if (hasFiles(e)) e.preventDefault();
    },
    { signal },
  );
  window.addEventListener(
    'dragleave',
    (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropzone.hidden = true;
    },
    { signal },
  );
  window.addEventListener(
    'drop',
    (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      dropzone.hidden = true;
      void importFiles(Array.from(e.dataTransfer?.files ?? []));
    },
    { signal },
  );

  void load();

  return {
    dispose() {
      disposed = true;
      events.abort();
      screen.remove();
    },
  };

  function showSkeleton(): void {
    count.textContent = '';
    status.replaceChildren();
    list.setAttribute('aria-busy', 'true');
    list.replaceChildren(
      ...Array.from({ length: SKELETON_CARDS }, () =>
        h('li', { class: 'song-card song-card--skeleton', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
      ),
    );
  }

  /** (Re)loads the list; `highlightId` marks a freshly imported song. */
  async function load(highlightId?: string): Promise<void> {
    if (!list.childElementCount) showSkeleton();
    let songs: SongMeta[];
    try {
      songs = await listSongs();
    } catch (err) {
      if (disposed) return;
      list.replaceChildren();
      list.removeAttribute('aria-busy');
      status.replaceChildren(
        h(
          'div',
          { class: 'empty', role: 'alert' },
          h('strong', null, 'The song library could not be loaded'),
          h('span', null, errorMessage(err)),
          h('button', { type: 'button', class: 'btn', onClick: () => void load() }, 'Try again'),
        ),
      );
      return;
    }
    if (disposed) return;

    const progress = getAllProgress();
    list.removeAttribute('aria-busy');
    list.replaceChildren(...songs.map((meta) => songCard(meta, progress[meta.id], remove)));
    count.textContent = songs.length ? String(songs.length) : '';
    status.replaceChildren(
      songs.length
        ? ''
        : h(
            'div',
            { class: 'empty' },
            h('strong', null, 'No songs yet'),
            h('span', null, 'Import a MusicXML or MIDI file to start practising.'),
          ),
    );

    if (highlightId) {
      const card = [...list.children].find((el) => (el as HTMLElement).dataset.id === highlightId);
      card?.classList.add('is-new');
      card?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      card?.querySelector<HTMLElement>('a')?.focus({ preventScroll: true });
    }
  }

  function showAlert(text: string): void {
    const alert = h(
      'div',
      { class: 'alert' },
      icon('alert', 18),
      h('span', { class: 'alert__text' }, text),
      h('button', { type: 'button', class: 'icon-btn icon-btn--small', 'aria-label': 'Dismiss', onClick: () => alert.remove() }, icon('close', 16)),
    );
    alerts.append(alert);
  }

  async function importFiles(files: File[]): Promise<void> {
    if (!files.length || importButton.disabled) return;
    alerts.replaceChildren();
    importButton.disabled = true;
    importLabel.textContent = 'Importing…';
    let lastImported: string | undefined;
    for (const file of files) {
      if (!isSupported(file)) {
        showAlert(`“${file.name}” is not a supported file. Use ${EXTENSIONS.join(', ')}.`);
        continue;
      }
      try {
        lastImported = (await importFile(file)).id;
      } catch (err) {
        showAlert(`“${file.name}” could not be imported. ${errorMessage(err)}`);
      }
      if (disposed) return;
    }
    importButton.disabled = false;
    importLabel.textContent = 'Import song';
    if (lastImported) await load(lastImported);
  }

  async function remove(meta: SongMeta): Promise<void> {
    try {
      await removeImported(meta.id);
      clearProgress(meta.id);
    } catch (err) {
      if (!disposed) showAlert(`“${meta.title}” could not be removed. ${errorMessage(err)}`);
      return;
    }
    if (!disposed) await load();
  }
}
