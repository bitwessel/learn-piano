import { SheetView } from '../sheet/sheetView';
import type { Song, SongFormat, SongMeta } from '../types';
import { parseSimpleSong, simpleToMusicXml } from './simpleFormat';
import { deleteStoredSong, getStoredSongData, listStoredSongs, putStoredSong } from './songStore';

export interface OpenedSong {
  song: Song;
  /** The rendered sheet music, or null for MIDI songs (which have no notation). */
  sheet: SheetView | null;
  dispose(): void;
}

const EXTENSIONS: Record<string, SongFormat> = {
  musicxml: 'musicxml',
  xml: 'musicxml',
  mxl: 'mxl',
  mid: 'midi',
  midi: 'midi',
  json: 'simple',
};

let builtIns: Promise<SongMeta[]> | null = null;

function listBuiltIns(): Promise<SongMeta[]> {
  builtIns ??= fetchAsset('songs/index.json')
    .then((data) => JSON.parse(decodeText(data)) as SongMeta[])
    .catch((error) => {
      builtIns = null; // let the next call try again
      throw error;
    });
  return builtIns;
}

/** The built-in songs (easy to hard) followed by the imported ones (oldest import first). */
export async function listSongs(): Promise<SongMeta[]> {
  const [builtIn, imported] = await Promise.all([listBuiltIns(), listStoredSongs()]);
  return [...builtIn, ...imported];
}

/**
 * Adds a song file to the library: MusicXML (.musicxml, .xml, .mxl), MIDI (.mid, .midi) or the simple
 * format (.json). The file is read completely before it is stored, so a file that cannot be played is
 * rejected here with a readable Error. Importing the same file again replaces the earlier copy.
 */
export async function importFile(file: File): Promise<SongMeta> {
  const data = await file.arrayBuffer();
  const format = detectFormat(file.name, new Uint8Array(data));
  const fallbackTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
  const meta: SongMeta = { id: `imported-${contentHash(new Uint8Array(data))}`, title: fallbackTitle, format, imported: true };

  if (format === 'midi') {
    const { midiToSong, readMidi } = await import('./midiSong');
    const midi = readMidi(data);
    meta.title = midi.name.trim() || midi.tracks.find((track) => track.name.trim())?.name.trim() || fallbackTitle;
    midiToSong(data, meta);
  } else if (format === 'simple') {
    const song = parseSimpleSong(decodeText(data));
    await SheetView.inspect(simpleToMusicXml(song), song.title);
    meta.title = song.title.trim();
    if (song.composer?.trim()) meta.composer = song.composer.trim();
    if (song.difficulty) meta.difficulty = song.difficulty;
  } else {
    const source = format === 'mxl' ? new Blob([data]) : decodeText(data);
    Object.assign(meta, await SheetView.inspect(source, fallbackTitle));
  }

  await putStoredSong(meta, data);
  return meta;
}

export function removeImported(id: string): Promise<void> {
  return deleteStoredSong(id);
}

/** Loads a song and, unless it is a MIDI file, draws its sheet music into `sheetContainer`. */
export async function openSong(
  meta: SongMeta,
  sheetContainer: HTMLElement,
  layout: 'horizontal' | 'wrapped',
): Promise<OpenedSong> {
  const data = await loadSongData(meta);

  if (meta.format === 'midi') {
    const { midiToSong } = await import('./midiSong');
    return { song: midiToSong(data, meta), sheet: null, dispose: () => {} };
  }

  const source =
    meta.format === 'mxl'
      ? new Blob([data])
      : meta.format === 'simple'
        ? simpleToMusicXml(parseSimpleSong(decodeText(data)))
        : decodeText(data);
  const sheet = await SheetView.create(sheetContainer, source, { layout });
  try {
    return { song: sheet.buildSong(meta), sheet, dispose: () => sheet.dispose() };
  } catch (error) {
    sheet.dispose();
    throw error;
  }
}

async function loadSongData(meta: SongMeta): Promise<ArrayBuffer> {
  if (meta.file) return fetchAsset(meta.file);
  const data = await getStoredSongData(meta.id);
  if (!data) throw new Error(`"${meta.title}" is no longer stored in this browser. Please import it again.`);
  return data;
}

async function fetchAsset(path: string): Promise<ArrayBuffer> {
  const response = await fetch(import.meta.env.BASE_URL + path);
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
  return response.arrayBuffer();
}

/** The file's content decides; the extension is only asked when the content does not say. */
function detectFormat(name: string, bytes: Uint8Array): SongFormat {
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic === 'MThd') return 'midi';
  if (magic.startsWith('PK')) return 'mxl';
  const start = decodeText(bytes.subarray(0, 256)).trimStart();
  if (start.startsWith('<')) return 'musicxml';
  if (start.startsWith('{')) return 'simple';
  const byExtension = EXTENSIONS[/\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? ''];
  if (byExtension) return byExtension;
  throw new Error(
    `"${name}" is not a song file this app can read. Import MusicXML (.musicxml, .xml, .mxl), MIDI (.mid, .midi) or a simple-format song (.json).`,
  );
}

/** Decodes a text file: UTF-8, or UTF-16 when it starts with a byte-order mark (some notation programs write that). */
function decodeText(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes);
}

/** A 64-bit content hash (cyrb53-style): the same file always gets the same song id, so its progress survives a re-import. */
function contentHash(bytes: Uint8Array): string {
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 2654435761);
    h2 = Math.imul(h2 ^ byte, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return [h2, h1].map((half) => (half >>> 0).toString(16).padStart(8, '0')).join('');
}
