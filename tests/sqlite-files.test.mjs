import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { sqliteFileKey, withSqliteReadOnly } from '../src/node/sqlite-files.mjs';

function makeSqliteDouble({
  failConstructor = null,
  failOnQuery = null,
  failImmutable = false,
  failImmutableOnQuery = false,
  onBeforeImmutableRead = null,
} = {}) {
  const opened = [];
  const execs = [];
  const prepared = [];
  let closed = 0;

  class Database {
    constructor(location, options) {
      opened.push(location);
      this.immutable = typeof location === 'string' && location.endsWith('?immutable=1');
      if (!this.immutable && failConstructor) {
        const err = typeof failConstructor === 'function' ? failConstructor() : failConstructor;
        throw err;
      }
      if (this.immutable && failImmutable) {
        const err = typeof failImmutable === 'function' ? failImmutable() : failImmutable;
        throw err;
      }
      this.db = new DatabaseSync(location, options);
    }
    exec(sql) {
      execs.push({ immutable: this.immutable, sql });
      return this.db.exec(sql);
    }
    prepare(sql) {
      prepared.push({ immutable: this.immutable, sql });
      if (!this.immutable && failOnQuery) {
        const err = typeof failOnQuery === 'function' ? failOnQuery(opened.length) : failOnQuery;
        if (err) throw err;
      }
      if (this.immutable && failImmutableOnQuery) {
        const err = typeof failImmutableOnQuery === 'function' ? failImmutableOnQuery() : failImmutableOnQuery;
        if (err) throw err;
      }
      if (this.immutable && onBeforeImmutableRead) onBeforeImmutableRead();
      return this.db.prepare(sql);
    }
    close() {
      closed++;
      this.db.close();
    }
  }

  return { Database, opened, execs, prepared, closed: () => closed };
}

function sqliteError(errcode, message) {
  return Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode });
}

async function closedWalDatabase(t, prefix = process.platform === 'win32' ? 'um wal #%中文 ' : 'um wal #?%中文 ') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.db');
  const writer = new DatabaseSync(file);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (val TEXT); INSERT INTO items VALUES ('ok');");
  writer.close();
  return { dir, file };
}

test('reads a closed WAL database without an extra probe query and applies default pragmas', async (t) => {
  const { file } = await closedWalDatabase(t);
  const dbl = makeSqliteDouble();
  const value = withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val);
  assert.equal(value, 'ok');
  assert.equal(dbl.opened.length, 1);
  assert.equal(dbl.prepared.length, 1, 'no extra sqlite_master probe query is run');
  assert.equal(dbl.closed(), 1);
  assert.deepEqual(dbl.execs, [
    { immutable: false, sql: 'PRAGMA busy_timeout = 200' },
    { immutable: false, sql: 'PRAGMA trusted_schema = OFF' },
  ]);
});

test('custom busyTimeoutMs still enforces trusted_schema = OFF', async (t) => {
  const { file } = await closedWalDatabase(t);
  const dbl = makeSqliteDouble();
  const value = withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
    busyTimeoutMs: 2000,
  });
  assert.equal(value, 'ok');
  assert.deepEqual(dbl.execs, [
    { immutable: false, sql: 'PRAGMA busy_timeout = 2000' },
    { immutable: false, sql: 'PRAGMA trusted_schema = OFF' },
  ]);
});

test('default bun-only policy skips fallback outside Bun and falls back on Bun', async (t) => {
  const { file } = await closedWalDatabase(t);
  const cantOpen = sqliteError(14, 'unable to open database file');
  const events = [];

  const nonBun = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.throws(
    () => withSqliteReadOnly(nonBun.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: false,
      onFallback: (event) => events.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(nonBun.opened.length, 1);
  assert.equal(nonBun.closed(), 1);
  assert.equal(events.at(-1).reason, 'policy-disabled');

  const bun = makeSqliteDouble({ failOnQuery: cantOpen });
  const value = withSqliteReadOnly(bun.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
    isBun: true,
    onFallback: (event) => events.push(event),
  });
  assert.equal(value, 'ok');
  assert.equal(bun.opened.length, 2);
  assert.equal(bun.opened[0], file);
  assert.match(bun.opened[1], /^file:.*\?immutable=1$/);
  assert.equal(bun.closed(), 2, 'both failed primary and immutable handles are closed');
  assert.deepEqual(
    bun.execs.filter((entry) => entry.immutable),
    [{ immutable: true, sql: 'PRAGMA trusted_schema = OFF' }],
    'busy_timeout is skipped on immutable handles while trusted_schema stays OFF',
  );
  assert.equal(events.at(-1).action, 'succeeded');

  // Empty WAL sidecar is treated as quiescent and remains eligible.
  await fs.writeFile(`${file}-wal`, '');
  const emptyWal = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.equal(
    withSqliteReadOnly(emptyWal.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, { isBun: true }),
    'ok',
  );
  assert.equal(emptyWal.opened.length, 2);
});

test('auto and never policies control fallback explicitly', async (t) => {
  const { file } = await closedWalDatabase(t);
  const cantOpen = sqliteError(14, 'unable to open database file');

  const auto = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.equal(
    withSqliteReadOnly(auto.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: false,
      immutableFallback: 'auto',
    }),
    'ok',
  );
  assert.equal(auto.opened.length, 2);

  const never = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.throws(
    () => withSqliteReadOnly(never.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      immutableFallback: 'never',
    }),
    /unable to open database file/,
  );
  assert.equal(never.opened.length, 1);
});

test('constructor failures, extended CANTOPEN codes, and unrelated errors never fall back', async (t) => {
  const { file } = await closedWalDatabase(t);
  const cases = [
    ['constructor', makeSqliteDouble({ failConstructor: sqliteError(14, 'unable to open database file') }), /unable to open/],
    ['ISDIR', makeSqliteDouble({ failOnQuery: sqliteError(526, 'unable to open database file') }), /unable to open/],
    ['DIRTYWAL', makeSqliteDouble({ failOnQuery: sqliteError(1294, 'unable to open database file') }), /unable to open/],
    ['SYMLINK', makeSqliteDouble({ failOnQuery: sqliteError(1550, 'unable to open database file') }), /unable to open/],
    ['corrupt', makeSqliteDouble({ failOnQuery: sqliteError(11, 'database disk image is malformed') }), /malformed/],
    ['broad message', makeSqliteDouble({ failOnQuery: new Error('backup failed: unable to open database file copy') }), /backup failed/],
    ['extended name', makeSqliteDouble({ failOnQuery: new Error('SQLITE_CANTOPEN_DIRTYWAL') }), /DIRTYWAL/],
  ];
  for (const [label, dbl, pattern] of cases) {
    assert.throws(
      () => withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, { isBun: true }),
      pattern,
      label,
    );
    assert.equal(dbl.opened.length, 1, `${label} must not attempt immutable fallback`);
  }

  // Message-only exact SQLITE_CANTOPEN without errcode still triggers the Bun fallback.
  for (const msg of ['unable to open database file', 'SQLITE_CANTOPEN: unable to open database file']) {
    const dbl = makeSqliteDouble({ failOnQuery: new Error(msg) });
    assert.equal(
      withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, { isBun: true }),
      'ok',
    );
    assert.equal(dbl.opened.length, 2);
  }
});

test('immutable fallback fails closed on live, unreadable, or non-file WAL and realpath errors', async (t) => {
  const { file } = await closedWalDatabase(t);
  const cantOpen = sqliteError(14, 'unable to open database file');

  // Unreadable -wal (EACCES) must block fallback.
  const deniedWalFs = {
    realpathSync: (p) => nodeFs.realpathSync(p),
    statSync: (p) => {
      if (p.endsWith('-wal')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return nodeFs.statSync(p);
    },
  };
  const deniedWal = makeSqliteDouble({ failOnQuery: cantOpen });
  const events = [];
  assert.throws(
    () => withSqliteReadOnly(deniedWal.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      fs: deniedWalFs,
      onFallback: (event) => events.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(deniedWal.opened.length, 1);
  assert.equal(events.at(-1).reason, 'wal-stat-error');

  // realpath failure (ELOOP) must block fallback.
  const badRealpathFs = {
    realpathSync: () => { throw Object.assign(new Error('too many symlinks'), { code: 'ELOOP' }); },
    statSync: (p) => nodeFs.statSync(p),
  };
  const badRealpath = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.throws(
    () => withSqliteReadOnly(badRealpath.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      fs: badRealpathFs,
      onFallback: (event) => events.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(badRealpath.opened.length, 1);
  assert.equal(events.at(-1).reason, 'realpath-error');

  // Non-file -wal directory must block fallback.
  await fs.mkdir(`${file}-wal`);
  t.after(() => fs.rm(`${file}-wal`, { recursive: true, force: true }));
  const dirWal = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.throws(
    () => withSqliteReadOnly(dirWal.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      onFallback: (event) => events.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(dirWal.opened.length, 1);
  assert.equal(events.at(-1).reason, 'wal-not-a-file');

  // Non-empty -wal must block fallback.
  await fs.rm(`${file}-wal`, { recursive: true, force: true });
  await fs.writeFile(`${file}-wal`, 'uncheckpointed');
  const liveWal = makeSqliteDouble({ failOnQuery: cantOpen });
  assert.throws(
    () => withSqliteReadOnly(liveWal.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      onFallback: (event) => events.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(liveWal.opened.length, 1);
  assert.equal(events.at(-1).reason, 'live-wal');
});

test('symlinked database checks the resolved target WAL sidecar', async (t) => {
  const { file } = await closedWalDatabase(t);
  // Mocked realpath exercises the symlink-resolution logic even on Windows without symlink privileges.
  const mockLinkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'um-mock-link-'));
  t.after(() => fs.rm(mockLinkDir, { recursive: true, force: true }));
  const virtualLink = path.join(mockLinkDir, 'virtual-link.db');
  await fs.copyFile(file, virtualLink);
  const mockRealpathSyncFs = {
    realpathSync: (p) => (p === virtualLink ? file : nodeFs.realpathSync(p)),
    statSync: (p) => nodeFs.statSync(p),
  };
  await fs.writeFile(`${file}-wal`, 'uncheckpointed');
  const mockEvents = [];
  const blockedByMock = makeSqliteDouble({ failOnQuery: sqliteError(14, 'unable to open database file') });
  assert.throws(
    () => withSqliteReadOnly(blockedByMock.Database, virtualLink, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      fs: mockRealpathSyncFs,
      onFallback: (event) => mockEvents.push(event),
    }),
    /unable to open database file/,
  );
  assert.equal(blockedByMock.opened.length, 1);
  assert.equal(mockEvents.at(-1).reason, 'live-wal');
  await fs.rm(`${file}-wal`, { force: true });

  const linkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'um-link-'));
  t.after(() => fs.rm(linkDir, { recursive: true, force: true }));
  const link = path.join(linkDir, 'linked.db');
  try {
    await fs.symlink(file, link);
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('symlinks are not permitted in this environment');
      return;
    }
    throw error;
  }

  // No -wal sits beside `link`, only beside the real target `file`.
  const before = await sqliteFileKey({ fs, path: link });
  await fs.writeFile(`${file}-wal`, 'uncheckpointed');
  const after = await sqliteFileKey({ fs, path: link });
  assert.notEqual(before, after, 'sqliteFileKey tracks the symlink target WAL');

  const dbl = makeSqliteDouble({ failOnQuery: sqliteError(14, 'unable to open database file') });
  assert.throws(
    () => withSqliteReadOnly(dbl.Database, link, (db) => db.prepare('SELECT val FROM items').get().val, { isBun: true }),
    /unable to open database file/,
  );
  assert.equal(dbl.opened.length, 1, 'fallback is blocked by the target WAL');
});

test('fallback failure closes the immutable handle and preserves the original error', async (t) => {
  const { file } = await closedWalDatabase(t);
  const original = sqliteError(14, 'original cantopen');
  const fallback = new Error('immutable open exploded');
  const events = [];

  const dbl = makeSqliteDouble({ failOnQuery: original, failImmutableOnQuery: fallback });
  assert.throws(
    () => withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      onFallback: (event) => {
        events.push(event);
        throw new Error('observer failure ignored');
      },
    }),
    (err) => err === original,
  );
  assert.equal(dbl.opened.length, 2);
  assert.equal(dbl.closed(), 2);
  assert.equal(events.at(-1).reason, 'immutable-error');
  assert.equal(events.at(-1).error, fallback);
});

test('TOCTOU change during immutable read discards the snapshot and retries the normal path once', async (t) => {
  const { file } = await closedWalDatabase(t);
  const original = sqliteError(14, 'original cantopen');

  // Case 1: file changes during immutable read, and the retry on the normal path succeeds.
  let reads = 0;
  let statCalls = 0;
  const changingFs = {
    realpathSync: (p) => nodeFs.realpathSync(p),
    statSync: (p) => {
      if (p.endsWith('-wal')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      statCalls++;
      const st = nodeFs.statSync(p);
      return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: statCalls >= 2 ? st.mtimeMs + 10 : st.mtimeMs, isFile: () => true };
    },
  };
  const succeedOnRetry = makeSqliteDouble({
    failOnQuery: (attempt) => (attempt === 1 ? original : null),
    onBeforeImmutableRead: () => { reads++; },
  });
  const events = [];
  const value = withSqliteReadOnly(succeedOnRetry.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
    isBun: true,
    fs: changingFs,
    onFallback: (event) => events.push(event),
  });
  assert.equal(value, 'ok');
  assert.equal(reads, 1);
  assert.equal(succeedOnRetry.opened.length, 3, 'primary -> immutable -> retry primary');
  assert.equal(succeedOnRetry.closed(), 3);
  assert.ok(events.some((event) => event.action === 'retry-primary' && event.reason === 'changed-during-read'));

  // Case 2: file changes during immutable read, and retry throws -> preserves original error.
  statCalls = 0;
  const failOnRetry = makeSqliteDouble({
    failOnQuery: (attempt) => (attempt === 1 ? original : null),
  });
  let constructors = 0;
  class VanishingDatabase extends failOnRetry.Database {
    constructor(location, options) {
      constructors++;
      if (constructors === 3) throw new Error('disappeared on retry');
      super(location, options);
    }
  }
  assert.throws(
    () => withSqliteReadOnly(VanishingDatabase, file, (db) => db.prepare('SELECT val FROM items').get().val, {
      isBun: true,
      fs: changingFs,
    }),
    (err) => err === original,
  );
});

test('Windows UNC, device, and extended long paths safely skip immutable fallback', async (t) => {
  const { file } = await closedWalDatabase(t);
  const original = sqliteError(14, 'unable to open database file');
  const badTargets = [
    '\\\\server\\share\\opencode.db',
    '\\\\?\\UNC\\server\\share\\opencode.db',
    '\\\\.\\pipe\\opencode.db',
    `\\\\?\\C:\\${'a'.repeat(260)}\\opencode.db`,
  ];

  for (const target of badTargets) {
    const events = [];
    const fakeFs = {
      realpathSync: () => target,
      statSync: (p) => nodeFs.statSync(p),
    };
    const dbl = makeSqliteDouble({ failOnQuery: original });
    assert.throws(
      () => withSqliteReadOnly(dbl.Database, file, (db) => db.prepare('SELECT val FROM items').get().val, {
        isBun: true,
        fs: fakeFs,
        onFallback: (event) => events.push(event),
      }),
      (err) => err === original,
      target,
    );
    assert.equal(dbl.opened.length, 1, target);
    assert.equal(events.at(-1).reason, 'unsupported-uri-path', target);
  }
});

test('sqliteFileKey tracks missing files, WAL updates, symlinks, and minimal fs objects without realpath', async (t) => {
  const { dir, file } = await closedWalDatabase(t);
  const keyNoRealpath = await sqliteFileKey({
    fs: { stat: (p) => fs.stat(p) },
    path: file,
  });
  assert.match(keyNoRealpath, /^\d+(?:\.\d+)?:\d+\|$/);
  assert.equal(await sqliteFileKey({ fs, path: path.join(dir, 'missing.db') }), null);

  // Mocked realpath verifies target WAL tracking and cache invalidation on retargeting.
  const other = path.join(dir, 'other.db');
  await fs.copyFile(file, other);
  const statMap = new Map([
    [file, { mtimeMs: 100, size: 10 }],
    [other, { mtimeMs: 100, size: 10 }],
  ]);
  const makeFs = (target, hasWal) => ({
    realpath: async () => target,
    stat: async (p) => {
      if (p === `${target}-wal` && hasWal) return { mtimeMs: 200, size: 5 };
      if (statMap.has(p)) return statMap.get(p);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  const link = path.join(dir, 'link.db');
  const k1 = await sqliteFileKey({ fs: makeFs(file, false), path: link });
  const k1Wal = await sqliteFileKey({ fs: makeFs(file, true), path: link });
  const k2 = await sqliteFileKey({ fs: makeFs(other, false), path: link });
  assert.notEqual(k1, k1Wal);
  assert.notEqual(k1, k2, 'retargeting symlink changes the cache key even with identical mtime and size');
});
