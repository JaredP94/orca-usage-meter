import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteReadOnly } from '../src/node/sqlite-files.mjs';

// Bun's node:sqlite opens a closed WAL database but fails its first query with SQLITE_CANTOPEN.
// Node reads the same file, so the failure is simulated here to cover the fallback on every runtime.
function failingSqlite({ errcode = 14, message = 'unable to open database file' } = {}) {
  const opened = [];
  let closed = 0;
  class Database {
    constructor(location, options) {
      opened.push(location);
      this.immutable = location.endsWith('?immutable=1');
      this.db = new DatabaseSync(location, options);
    }
    exec(sql) { return this.db.exec(sql); }
    prepare(sql) {
      if (!this.immutable) throw Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode });
      return this.db.prepare(sql);
    }
    close() { closed++; this.db.close(); }
  }
  return { Database, opened, closed: () => closed };
}

async function closedWalDatabase(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'um wal #'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.db');
  const writer = new DatabaseSync(file);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (val TEXT); INSERT INTO items VALUES ('ok');");
  writer.close();
  return file;
}

test('a closed WAL database is readable', async (t) => {
  const db = openSqliteReadOnly(DatabaseSync, await closedWalDatabase(t));
  try {
    assert.equal(db.prepare('SELECT val FROM items').get().val, 'ok');
  } finally {
    db.close();
  }
});

test('SQLITE_CANTOPEN without a write-ahead log falls back to an immutable open', async (t) => {
  const file = await closedWalDatabase(t);
  const { Database, opened, closed } = failingSqlite();
  const db = openSqliteReadOnly(Database, file);
  try {
    assert.equal(db.prepare('SELECT val FROM items').get().val, 'ok');
    assert.equal(opened.length, 2);
    assert.equal(opened[0], file);
    assert.match(opened[1], /^file:.*\?immutable=1$/);
    assert.equal(closed(), 1, 'the failed handle is closed');
  } finally {
    db.close();
  }
});

test('an immutable open is never used when a write-ahead log has data or the error is different', async (t) => {
  const file = await closedWalDatabase(t);
  const corrupt = failingSqlite({ errcode: 11, message: 'database disk image is malformed' });
  assert.throws(() => openSqliteReadOnly(corrupt.Database, file), /malformed/);
  assert.equal(corrupt.opened.length, 1);

  await fs.writeFile(`${file}-wal`, 'uncheckpointed');
  const live = failingSqlite();
  assert.throws(() => openSqliteReadOnly(live.Database, file), /unable to open/);
  assert.equal(live.opened.length, 1);
});
