import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// Recent writes can exist only in SQLite's write-ahead log. The shared-memory file is coordination state.
export async function sqliteFileKey({ fs, path }) {
  const parts = [];
  for (const suffix of ['', '-wal']) {
    try {
      const st = await fs.stat(path + suffix);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      if (suffix === '') return null;
      parts.push('');
    }
  }
  return parts.join('|');
}

const DEFAULT_SQLITE_INIT = (db) => db.exec('PRAGMA busy_timeout = 200; PRAGMA trusted_schema = OFF');

// Under Bun's node:sqlite, opening a WAL-mode DB read-only fails with SQLITE_CANTOPEN (14) on the
// first query when no -shm sidecar exists. Fall back to immutable=1 only when there is no live -wal.
export function openSqliteReadOnly(DatabaseSync, filePath, init = DEFAULT_SQLITE_INIT) {
  let db;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    init(db);
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (error) {
    try { db?.close(); } catch {}
    if (!isCantOpen(error) || hasLiveWal(filePath)) throw error;
  }
  let immutable;
  try {
    immutable = new DatabaseSync(`${pathToFileURL(filePath).href}?immutable=1`, { readOnly: true });
    init(immutable);
    return immutable;
  } catch (error) {
    try { immutable?.close(); } catch {}
    throw error;
  }
}

function isCantOpen(error) {
  return error?.errcode === 14 || /unable to open database file|SQLITE_CANTOPEN/i.test(String(error?.message ?? error));
}

function hasLiveWal(filePath) {
  try {
    return fs.statSync(`${filePath}-wal`).size > 0;
  } catch {
    return false;
  }
}
