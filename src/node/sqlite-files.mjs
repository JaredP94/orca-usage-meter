import nodeFs from 'node:fs';
import { pathToFileURL } from 'node:url';

const SQLITE_CANTOPEN = 14;
const DEFAULT_BUSY_TIMEOUT_MS = 200;
const isBunRuntime = () => Boolean(globalThis.process?.versions?.bun);

// Recent writes can exist only in SQLite's write-ahead log. The shared-memory file is coordination state.
// Follow symlinks so the key tracks the real database and its adjacent -wal sidecar.
export async function sqliteFileKey({ fs, path }) {
  let target = path;
  if (typeof fs.realpath === 'function') {
    try {
      target = await fs.realpath(path);
    } catch (error) {
      if (isMissingPath(error)) return null;
      throw error;
    }
  }
  const parts = [];
  for (const suffix of ['', '-wal']) {
    try {
      const st = await fs.stat(target + suffix);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      if (suffix === '') return null;
      parts.push('');
    }
  }
  if (target !== path) parts.push(target);
  return parts.join('|');
}

// Open a SQLite database read-only, execute `read(db)`, and always close the handle.
// Under Bun's node:sqlite, opening a closed WAL-mode DB read-only succeeds but fails its first query
// with SQLITE_CANTOPEN (14) when no -shm sidecar exists. Under the default `'bun-only'` policy,
// fall back to `?immutable=1` only after confirming the resolved target has no live or unreadable
// -wal sidecar and converts safely to a file URI, then recheck file stamps to avoid returning or
// caching a torn snapshot. Callers should keep `read(db)` free of external mutations.
export function withSqliteReadOnly(DatabaseSync, filePath, read, options = {}) {
  const {
    busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
    trustedSchema = false,
    immutableFallback = 'bun-only',
    fs = nodeFs,
    isBun = isBunRuntime(),
    onFallback = null,
    init = null,
  } = options;

  const configure = (db, { immutable = false } = {}) => {
    if (!immutable && Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0) {
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    }
    if (!trustedSchema) db.exec('PRAGMA trusted_schema = OFF');
    if (init) init(db, { immutable });
  };

  const runPrimary = () => {
    // Constructor errors (missing file, directory, permission denied) intentionally bypass fallback.
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      configure(db, { immutable: false });
      return { ok: true, value: read(db) };
    } catch (error) {
      return { ok: false, error };
    } finally {
      closeQuietly(db);
    }
  };

  const primary = runPrimary();
  if (primary.ok) return primary.value;

  const originalError = primary.error;
  const emit = (event) => {
    try {
      onFallback?.({ filePath, runtime: isBun ? 'bun' : 'node', ...event });
    } catch {}
  };

  if (!shouldAllowImmutable(immutableFallback, isBun)) {
    emit({ action: 'skipped', reason: 'policy-disabled', error: originalError });
    throw originalError;
  }
  if (!isPlainCantOpen(originalError)) {
    emit({ action: 'skipped', reason: 'non-cantopen-error', error: originalError });
    throw originalError;
  }

  const gate = inspectImmutableTarget(filePath, fs);
  if (!gate.ok) {
    emit({ action: 'skipped', reason: gate.reason, error: originalError });
    throw originalError;
  }

  emit({ action: 'attempt', reason: 'closed-wal-fallback', target: gate.target, error: originalError });

  let value;
  try {
    const immutable = new DatabaseSync(gate.uri, { readOnly: true });
    try {
      configure(immutable, { immutable: true });
      value = read(immutable);
    } finally {
      closeQuietly(immutable);
    }
  } catch (fallbackError) {
    emit({ action: 'failed', reason: 'immutable-error', target: gate.target, error: fallbackError });
    throw originalError;
  }

  const after = captureDbStamp(gate.target, fs);
  if (!after.ok || !sameStamp(gate.stamp, after.stamp)) {
    emit({
      action: 'retry-primary',
      reason: after.ok ? 'changed-during-read' : after.reason,
      target: gate.target,
    });
    // A writer may have appeared and created -shm/-wal; try the normal path once before failing.
    try {
      const retry = runPrimary();
      if (retry.ok) return retry.value;
    } catch (retryError) {
      emit({ action: 'failed', reason: 'retry-primary-error', target: gate.target, error: retryError });
    }
    throw originalError;
  }

  emit({ action: 'succeeded', target: gate.target });
  return value;
}

function shouldAllowImmutable(policy, isBun) {
  if (policy === 'auto') return true;
  if (policy === 'never') return false;
  return isBun;
}

function isPlainCantOpen(error) {
  if (typeof error?.errcode === 'number') return error.errcode === SQLITE_CANTOPEN;
  const text = String(error?.message ?? error);
  return /\bSQLITE_CANTOPEN\b/i.test(text) || /^unable to open database file$/i.test(text.trim());
}

function isMissingPath(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function inspectImmutableTarget(filePath, fs) {
  let target;
  try {
    target = fs.realpathSync(filePath);
  } catch (error) {
    return { ok: false, reason: isMissingPath(error) ? 'missing-target' : 'realpath-error' };
  }
  const uri = toImmutableUri(target);
  if (!uri) return { ok: false, reason: 'unsupported-uri-path' };
  const snapshot = captureDbStamp(target, fs);
  if (!snapshot.ok) return snapshot;
  if (snapshot.stamp.walSize > 0) return { ok: false, reason: 'live-wal' };
  return { ok: true, target, uri, stamp: snapshot.stamp };
}

function toImmutableUri(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  if (filePath.startsWith('\\\\?\\UNC\\') || filePath.startsWith('\\\\.\\')) return null;
  if (filePath.startsWith('\\\\?\\') && filePath.length - 4 >= 260) return null;
  if (filePath.startsWith('\\\\') && !filePath.startsWith('\\\\?\\')) return null;
  let url;
  try {
    url = pathToFileURL(filePath);
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;
  if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') return null;
  return `${url.href}?immutable=1`;
}

function captureDbStamp(target, fs) {
  const main = statQuietly(fs, target, { allowMissing: false });
  if (!main.ok) return main;
  if (!main.stat.isFile()) return { ok: false, reason: 'not-a-file' };
  const wal = statQuietly(fs, `${target}-wal`, { allowMissing: true });
  if (!wal.ok) return { ok: false, reason: 'wal-stat-error' };
  if (wal.stat && !wal.stat.isFile()) return { ok: false, reason: 'wal-not-a-file' };
  return {
    ok: true,
    stamp: {
      main: formatStat(main.stat),
      wal: wal.stat ? formatStat(wal.stat) : '',
      walSize: wal.stat ? wal.stat.size : 0,
    },
  };
}

function statQuietly(fs, target, { allowMissing }) {
  try {
    return { ok: true, stat: fs.statSync(target) };
  } catch (error) {
    if (isMissingPath(error)) {
      return allowMissing ? { ok: true, stat: null } : { ok: false, reason: 'missing-target' };
    }
    return { ok: false, reason: 'stat-error' };
  }
}

function formatStat(stat) {
  return `${stat.dev ?? ''}:${stat.ino ?? ''}:${stat.size}:${stat.mtimeMs}`;
}

function sameStamp(a, b) {
  return a.main === b.main && a.wal === b.wal;
}

function closeQuietly(db) {
  try {
    db?.close();
  } catch {}
}
