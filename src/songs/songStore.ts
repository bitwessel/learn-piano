import type { SongMeta } from '../types';

/**
 * Persistent storage for imported song files: IndexedDB, with the metadata kept apart from the file
 * bytes so that listing the library does not read every file. When IndexedDB is unavailable (some
 * private-browsing modes), songs are kept in memory for the session instead.
 */

const DB_NAME = 'learn-piano';
const META_STORE = 'imported-meta';
const DATA_STORE = 'imported-data';

interface MetaRecord {
  id: string;
  meta: SongMeta;
  addedAt: number;
}

const memory = new Map<string, { record: MetaRecord; data: ArrayBuffer }>();
let database: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(META_STORE, { keyPath: 'id' });
        request.result.createObjectStore(DATA_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return database;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('The browser storage failed.'));
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('The browser storage failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('The browser storage is full or unavailable.'));
  });
}

/** Stores a song file. Importing the same song again keeps its place in the list. */
export async function putStoredSong(meta: SongMeta, data: ArrayBuffer): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    const addedAt = memory.get(meta.id)?.record.addedAt ?? Date.now();
    memory.set(meta.id, { record: { id: meta.id, meta, addedAt }, data });
    return;
  }
  const transaction = db.transaction([META_STORE, DATA_STORE], 'readwrite');
  const metaStore = transaction.objectStore(META_STORE);
  const existing = (await done(metaStore.get(meta.id))) as MetaRecord | undefined;
  metaStore.put({ id: meta.id, meta, addedAt: existing?.addedAt ?? Date.now() } satisfies MetaRecord);
  transaction.objectStore(DATA_STORE).put(data, meta.id);
  await committed(transaction);
}

/** The imported songs, oldest import first. */
export async function listStoredSongs(): Promise<SongMeta[]> {
  const db = await openDatabase();
  const records = db
    ? ((await done(db.transaction(META_STORE).objectStore(META_STORE).getAll())) as MetaRecord[])
    : [...memory.values()].map((entry) => entry.record);
  return records.sort((a, b) => a.addedAt - b.addedAt).map((record) => record.meta);
}

export async function getStoredSongData(id: string): Promise<ArrayBuffer | undefined> {
  const db = await openDatabase();
  if (!db) return memory.get(id)?.data;
  return (await done(db.transaction(DATA_STORE).objectStore(DATA_STORE).get(id))) as ArrayBuffer | undefined;
}

export async function deleteStoredSong(id: string): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    memory.delete(id);
    return;
  }
  const transaction = db.transaction([META_STORE, DATA_STORE], 'readwrite');
  transaction.objectStore(META_STORE).delete(id);
  transaction.objectStore(DATA_STORE).delete(id);
  await committed(transaction);
}
