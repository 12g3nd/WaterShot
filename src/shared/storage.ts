import type { StoredCapture } from './types';

const DB_NAME = 'watershot_db';
const DB_VERSION = 1;
const STORE_NAME = 'captures';
const MAX_STORED_CAPTURES = 10;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('capturedAt', 'metadata.capturedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function saveCapture(capture: StoredCapture): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(capture);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save capture'));
  });
  await pruneOldCaptures(db);
  db.close();
}

export async function getCapture(id: string): Promise<StoredCapture | null> {
  const db = await openDb();
  const result = await new Promise<StoredCapture | null>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve((req.result as StoredCapture | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error('Failed to load capture'));
  });
  db.close();
  return result;
}

export async function deleteCapture(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to delete capture'));
  });
  db.close();
}

async function pruneOldCaptures(db: IDBDatabase): Promise<void> {
  const allKeys = await new Promise<Array<{ id: string; capturedAt: string }>>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const items = (req.result as StoredCapture[]).map((c) => ({
        id: c.id,
        capturedAt: c.metadata.capturedAt,
      }));
      resolve(items);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to prune captures'));
  });

  if (allKeys.length <= MAX_STORED_CAPTURES) return;
  allKeys.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  const toDelete = allKeys.slice(0, allKeys.length - MAX_STORED_CAPTURES);

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const item of toDelete) {
      store.delete(item.id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to delete old captures'));
  });
}
