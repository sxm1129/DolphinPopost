/**
 * Shared Popost storage for the React shell and the canvas editor (port of the product's
 * browser-storage.mjs). IndexedDB is authoritative once a key is migrated; legacy localStorage
 * keys (`popost-product:*`) stay untouched as a fallback copy. Nothing is ever deleted to free quota.
 */
const PREFIX = 'popost-product:';
const DB_NAME = 'popost-workspace-v24';
const STORE = 'records';
const DEFAULT_WRITE_ERROR = '项目保存失败，请检查浏览器存储权限。';

const memory = new Map<string, unknown>();
let database: IDBDatabase | undefined;
let initialization: Promise<void> | undefined;
let pending: Promise<void> = Promise.resolve();
const failures = new Map<string, unknown>();

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('浏览器项目存储被占用，请关闭旧工作台页面后重试。'));
  });
}

function requireDatabase(): IDBDatabase {
  if (!database) throw new Error('项目存储尚未初始化');
  return database;
}

function transactionWrite(key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = requireDatabase().transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('项目存储写入失败'));
  });
}

function loadAllRecords(): Promise<void> {
  return new Promise((resolve, reject) => {
    // Keep the scan and migration under one lock. Another tab may save while this one opens.
    const tx = requireDatabase().transaction(STORE, 'readwrite');
    const records = tx.objectStore(STORE);
    const loaded = new Map<string, unknown>();
    const cursor = records.openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (row) {
        loaded.set(String(row.key), row.value);
        row.continue();
        return;
      }
      try {
        migrateLegacyRecords(records, loaded);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
    tx.oncomplete = () => {
      // Preserve synchronous writeStored calls made while opening the database.
      for (const [key, value] of loaded) if (!memory.has(key)) memory.set(key, value);
      resolve();
    };
    tx.onabort = () => reject(tx.error ?? new Error('项目存储初始化失败'));
  });
}

/** Legacy localStorage records that IndexedDB does not know yet. Malformed JSON is skipped. */
function migrateLegacyRecords(records: IDBObjectStore, loaded: Map<string, unknown>): void {
  for (let i = 0; i < localStorage.length; i++) {
    const fullKey = localStorage.key(i);
    if (!fullKey?.startsWith(PREFIX)) continue;
    const key = fullKey.slice(PREFIX.length);
    if (loaded.has(key) || memory.has(key)) continue;
    let value: unknown;
    try {
      value = JSON.parse(localStorage.getItem(fullKey) ?? 'null');
    } catch {
      continue;
    }
    records.add(value, key);
    loaded.set(key, value);
  }
}

export function initStorage(): Promise<void> {
  if (!initialization) {
    const start = (async () => {
      const db = await openDatabase();
      database = db;
      try {
        await loadAllRecords();
      } catch (error) {
        db.close();
        if (database === db) database = undefined;
        throw error;
      }
    })();
    const guarded: Promise<void> = start.catch((error: unknown) => {
      if (initialization === guarded) initialization = undefined;
      throw error;
    });
    initialization = guarded;
  }
  return initialization;
}

export function readStored<T>(key: string, fallback: T): T {
  if (memory.has(key)) return memory.get(key) as T;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PREFIX + key) || 'null');
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function notifyWriteFailure(error: unknown): void {
  const detail = error instanceof Error && error.message ? error.message : DEFAULT_WRITE_ERROR;
  window.dispatchEvent(new CustomEvent('popost-storage-error', { detail }));
}

function reportWriteFailure(key: string, error: unknown): never {
  failures.set(key, error);
  notifyWriteFailure(error);
  throw error;
}

export function writeStored(key: string, value: unknown): void {
  // Snapshot before asynchronous persistence so later in-place mutations by the caller are harmless.
  const snapshot = structuredClone(value);
  memory.set(key, snapshot);
  pending = pending
    .catch(() => {})
    .then(async () => {
      await initStorage();
      await transactionWrite(key, snapshot);
      failures.delete(key);
    })
    .catch((error: unknown) => reportWriteFailure(key, error));
  // Avoid unhandled rejections for synchronous UI changes; flushStorage is the durability gate.
  pending.catch(() => {});
}

export async function flushStorage(): Promise<void> {
  await initStorage();
  await pending;
  const firstFailure = failures.values().next();
  if (!firstFailure.done) throw firstFailure.value;
}

function readRecord(key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tx = requireDatabase().transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Re-read `key` from IndexedDB (picks up writes of another window) and replace the in-memory copy. */
export async function refreshStored<T>(key: string, fallback: T): Promise<T> {
  await initStorage();
  const value = ((await readRecord(key)) ?? fallback) as T;
  memory.set(key, value);
  return value;
}

/**
 * Read a consistent snapshot after flushStorage(). Run the edit synchronously in the
 * last request handler so the transaction stays active through the final put().
 */
export function transactStored<T extends Record<string, unknown>, R>(
  defaults: T,
  mode: 'readonly' | 'readwrite',
  edit: (snapshot: T) => { result: R; writes?: Partial<T> },
): Promise<R> {
  let validationFailed = false;
  return new Promise<R>((resolve, reject) => {
    const tx = requireDatabase().transaction(STORE, mode);
    const records = tx.objectStore(STORE);
    const snapshot = { ...defaults };
    const keys = Object.keys(defaults) as (keyof T & string)[];
    if (!keys.length) throw new Error('Missing storage keys');
    let remaining = keys.length;
    let result: R;
    let writeError: unknown;
    tx.oncomplete = () => {
      for (const key of keys) memory.set(key, snapshot[key]);
      resolve(result);
    };
    tx.onabort = () => {
      reject(writeError ?? tx.error ?? new Error('项目存储事务中止'));
    };
    for (const key of keys) {
      const request = records.get(key);
      request.onsuccess = () => {
        snapshot[key] = request.result ?? defaults[key];
        if (--remaining) return;
        let changes;
        try {
          changes = edit(snapshot);
        } catch (error) {
          // A validation error (including 409) is not a storage failure.
          validationFailed = true;
          tx.onabort = () => reject(error);
          tx.abort();
          return;
        }
        result = changes.result;
        if (!changes.writes) return;
        try {
          for (const [name, value] of Object.entries(changes.writes)) records.put(value, name);
          Object.assign(snapshot, changes.writes);
        } catch (error) {
          // Synchronous put failures do not automatically roll back earlier requests.
          writeError = error;
          try { tx.abort(); } catch { /* already aborted */ }
        }
      };
    }
  }).catch((error) => {
    if (mode === 'readwrite' && !validationFailed) notifyWriteFailure(error);
    throw error;
  });
}
