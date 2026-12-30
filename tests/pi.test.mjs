import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPiParser, parsePiTranscript } from '../src/core/records.mjs';
import { createPiSource } from '../src/node/pi-source.mjs';
import { createScanner } from '../src/node/scan.mjs';

test('Pi parser includes openai-codex, skips bridged providers and restores its state', () => {
  const lines = [
    { type: 'session', id: 'pi-sess-1', timestamp: '2026-12-20T10:00:00.000Z', cwd: '/Users/dev/project-alpha' },
    { type: 'message', id: 'msg-1', timestamp: '2026-12-20T10:00:01.000Z', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.3-astra', usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 } } },
    { type: 'message', id: 'msg-2', timestamp: '2026-12-20T10:00:02.000Z', message: { role: 'assistant', provider: 'claude-bridge', model: 'claude-fable-5-2', usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10 } } },
    { type: 'message', id: 'msg-3', timestamp: '2026-12-20T10:00:03.000Z', message: { role: 'assistant', provider: 'antigravity', model: 'gemini-4-neon', usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 } } },
    { type: 'message', id: 'msg-4', timestamp: '2026-12-20T10:00:04.000Z', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.3-astra', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } },
  ].map((o) => JSON.stringify(o)).join('\n');

  const recs = parsePiTranscript(lines, { sessionId: 'fallback', project: 'fallback' });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].provider, 'pi');
  assert.equal(recs[0].sessionId, 'pi-sess-1');
  assert.equal(recs[0].project, 'project-alpha');
  assert.equal(recs[0].cwd, '/Users/dev/project-alpha');
  assert.equal(recs[0].model, 'gpt-6.3-astra');
  assert.equal(recs[0].input, 100);
  assert.equal(recs[0].output, 20);
  assert.equal(recs[0].cacheRead, 50);

  const p = createPiParser({ sessionId: 'fallback' });
  p.push(`${lines}\n`);
  const restored = createPiParser({ sessionId: 'fallback' }, p.state());
  assert.equal(restored.records().length, 1);
  assert.equal(restored.records()[0].key, recs[0].key);
});

test('createPiSource returns folder:null when sessions dir is missing and caches when present', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'um-pi-'));
  try {
    const missingSrc = createPiSource({ home: dir, env: {} });
    const missingRes = await missingSrc.scan();
    assert.equal(missingRes.folder, null);
    assert.equal(missingRes.sources.length, 0);

    const sessDir = path.join(dir, '.pi', 'agent', 'sessions', '--Users-dev-app--');
    await fs.mkdir(sessDir, { recursive: true });
    const file = path.join(sessDir, 's1.jsonl');
    const content = [
      JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-12-20T10:00:00.000Z', cwd: '/Users/dev/app' }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-20T10:00:05.000Z', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', usage: { input: 200, output: 30, cacheRead: 100, cacheWrite: 0 } } }),
    ].join('\n') + '\n';
    await fs.writeFile(file, content);

    const cacheFile = path.join(dir, 'pi-cache-v1.json');
    const src1 = createPiSource({ home: dir, env: {}, cacheFile });
    const res1 = await src1.scan();
    assert.equal(res1.folder.state, 'ok');
    assert.equal(res1.folder.kind, 'pi');
    assert.equal(res1.folder.files, 1);
    assert.equal(res1.folder.records, 1);
    await src1.flush();

    const src2 = createPiSource({ home: dir, env: {}, cacheFile });
    const res2 = await src2.scan();
    assert.equal(res2.folder.records, 1);
    assert.equal(res2.changed, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const T = '2026-12-20T10:00:05.000Z';
const session = (id, cwd = '/work/app') => ({ type: 'session', id, timestamp: '2026-12-20T10:00:00.000Z', cwd });
const message = (id, { timestamp = T, usage, ...extra } = {}) => ({
  type: 'message', id, timestamp,
  message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', usage: { input: 200, output: 30, cacheRead: 100, cacheWrite: 0, ...usage }, ...extra },
});
const jsonl = (...items) => items.map((item) => `${JSON.stringify(item)}\n`).join('');

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'um-pi-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const sessions = path.join(base, '.pi', 'agent', 'sessions');
  await fs.mkdir(path.join(sessions, '--work-app--'), { recursive: true });
  return { base, sessions, cacheFile: path.join(base, 'cache', 'usage.json'), file: (name) => path.join(sessions, '--work-app--', name) };
}

test('a message id repeated in one file keeps one row, also after a restore', () => {
  const ctx = { sessionId: 'fallback' };
  const first = createPiParser(ctx);
  first.push(jsonl(session('s1'), message('m1'), message('m1', { usage: { output: 40 } })));
  assert.equal(first.table().length, 1);
  assert.equal(first.records()[0].output, 40);
  const restored = createPiParser(ctx, first.state());
  restored.push(jsonl(message('m1', { usage: { output: 50 } }), message('m2')));
  assert.equal(restored.table().length, 2);
  assert.equal(restored.records()[0].output, 50);
});

test('the same id at another time is another message; equivalent ISO timestamps dedupe', () => {
  assert.equal(parsePiTranscript(jsonl(message('m1'), message('m1', { timestamp: '2026-12-20T10:00:06.000Z' })), {}).length, 2);
  assert.equal(parsePiTranscript(jsonl(
    message('m1', { timestamp: '2026-12-20T10:00:05.000Z' }),
    message('m1', { timestamp: '2026-12-20T10:00:05Z' }),
  ), {}).length, 1);
});

test('an unusable entry timestamp falls back to the message timestamp', () => {
  const ms = Date.parse(T);
  for (const timestamp of ['not a date', undefined]) {
    const recs = parsePiTranscript(jsonl({ ...message('m1', { timestamp: ms }), timestamp, message: { ...message('m1').message, timestamp: ms } }), {});
    assert.equal(recs.length, 1);
    assert.equal(Date.parse(recs[0].ts), ms);
  }
  assert.equal(parsePiTranscript(jsonl(message('m1', { timestamp: 'not a date' })), {}).length, 0);
});

test('the 1-hour part of a cache write is kept and never exceeds the write', () => {
  const recs = parsePiTranscript(jsonl(
    message('m1', { usage: { cacheWrite: 80, cacheWrite1h: 60 } }),
    message('m2', { usage: { cacheWrite: 80, cacheWrite1h: 90 } }),
    message('m3', { usage: { cacheWrite: 80 } }),
  ), {});
  assert.deepEqual(recs.map((r) => [r.cacheWrite, r.cacheWrite1h]), [[80, 60], [80, 80], [80, 0]]);
});

test('messages a fork copies count once across files', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(fx.file('a.jsonl'), jsonl(session('a'), message('m1'), message('m2')));
  await fs.writeFile(fx.file('b.jsonl'), jsonl(session('b'), message('m1'), message('m2'), message('m3')));
  const result = await createScanner({ env: {}, home: fx.base, threads: 0 }).scan();
  assert.deepEqual(result.sources.map((source) => source.table.length), [2, 3]);
  assert.equal(result.records.toRecords().length, 3);
  assert.equal(result.folders.find((folder) => folder.kind === 'pi').records, 3);
});

test('an appended session is read from where the last scan stopped', async (t) => {
  const fx = await fixture(t);
  const file = fx.file('a.jsonl');
  await fs.writeFile(file, jsonl(session('s1'), message('m1')));
  const starts = [];
  const counting = {
    ...fs,
    open: async (...args) => {
      const fh = await fs.open(...args);
      return { read: (buf, at, length, pos) => (length > 1 && starts.push(pos), fh.read(buf, at, length, pos)), close: () => fh.close() };
    },
  };
  const src = createPiSource({ home: fx.base, env: {}, fs: counting });
  assert.equal((await src.scan()).folder.records, 1);
  assert.deepEqual(starts.splice(0), [0]);

  const { size } = await fs.stat(file);
  const line = jsonl(message('m2'));
  await fs.appendFile(file, line.slice(0, 40)); // a line still being written
  assert.equal((await src.scan()).folder.records, 1);
  await fs.appendFile(file, line.slice(40));
  const res = await src.scan();
  assert.equal(res.folder.records, 2);
  assert.deepEqual(starts, [size, size]);
  assert.equal(res.sources[0].table.toRecords()[1].sessionId, 's1', 'the session line before the tail still applies');
  assert.equal((await src.scan()).changed, false);
});

test('a replaced session file with the same mtime and size is read again, also after a restart', async (t) => {
  const fx = await fixture(t);
  const file = fx.file('a.jsonl');
  const cacheFile = path.join(fx.base, 'pi-cache.json');
  const at = new Date(T);
  await fs.writeFile(file, jsonl(session('s1'), message('m1')));
  if ((await fs.stat(file, { bigint: true })).ino < 1n) return t.skip('this file system has no inode the scanner can trust');
  await fs.utimes(file, at, at);
  const src = createPiSource({ home: fx.base, env: {}, cacheFile });
  await src.scan();
  await src.flush();
  const spare = path.join(fx.base, 'spare');
  await fs.writeFile(spare, jsonl(session('s1'), message('m2')));
  await fs.utimes(spare, at, at);
  await fs.rename(spare, file);
  for (const source of [src, createPiSource({ home: fx.base, env: {}, cacheFile })]) {
    const res = await source.scan();
    assert.equal(res.changed, true);
    assert.match(res.sources[0].table.toRecords()[0].key, /"m2"/);
  }
});

test('a symlinked session file is resolved and read once; a symlinked directory is not followed', async (t) => {
  const fx = await fixture(t);
  const outside = path.join(fx.base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'x.jsonl'), jsonl(session('x'), message('m1')));
  await fs.writeFile(path.join(outside, 'y.jsonl'), jsonl(session('y'), message('m2')));
  try {
    await fs.symlink(path.join(outside, 'x.jsonl'), fx.file('one.jsonl'));
    await fs.symlink(path.join(outside, 'x.jsonl'), fx.file('two.jsonl'));
    await fs.symlink(outside, path.join(fx.sessions, 'linked'), 'dir');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('symlinks need a privilege here');
    throw error;
  }
  const res = await createPiSource({ home: fx.base, env: {} }).scan();
  assert.deepEqual(res.sources.map((source) => source.id), [path.join(outside, 'x.jsonl')]);
  assert.equal(res.errors, 0);
});

test('PI_CODING_AGENT_DIR replaces the default folder', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(fx.file('a.jsonl'), jsonl(session('a'), message('m1')));
  const agentDir = path.join(fx.base, 'elsewhere');
  await fs.mkdir(path.join(agentDir, 'sessions'), { recursive: true });
  await fs.writeFile(path.join(agentDir, 'sessions', 'b.jsonl'), jsonl(session('b'), message('m2'), message('m3')));
  const { folder } = await createPiSource({ home: fx.base, env: { PI_CODING_AGENT_DIR: agentDir } }).scan();
  assert.deepEqual([folder.path, folder.source, folder.records], [path.join(agentDir, 'sessions'), 'environment', 2]);
  const fallback = await createPiSource({ home: fx.base, env: { PI_CODING_AGENT_DIR: ' ' } }).scan();
  assert.deepEqual([fallback.folder.path, fallback.folder.source, fallback.folder.records], [fx.sessions, 'default', 1]);
});

test('PI_CODING_AGENT_SESSION_DIR and settings.json sessionDir override the sessions directory', async (t) => {
  const fx = await fixture(t);
  const directDir = path.join(fx.base, 'flat-sessions');
  await fs.mkdir(directDir, { recursive: true });
  await fs.writeFile(path.join(directDir, 'd1.jsonl'), jsonl(session('d1'), message('md1')));
  const direct = await createPiSource({ home: fx.base, env: { PI_CODING_AGENT_SESSION_DIR: directDir } }).scan();
  assert.deepEqual([direct.folder.path, direct.folder.source, direct.folder.records], [directDir, 'environment', 1]);

  const customDir = path.join(fx.base, '.pi', 'agent', 'custom-sessions');
  await fs.mkdir(customDir, { recursive: true });
  await fs.writeFile(path.join(customDir, 'c1.jsonl'), jsonl(session('c1'), message('mc1')));
  await fs.writeFile(path.join(fx.base, '.pi', 'agent', 'settings.json'), JSON.stringify({ sessionDir: 'custom-sessions' }));
  await fs.writeFile(path.join(fx.base, '.pi', 'agent', 'auth.json'), '{"token":"secret"}');
  const readFiles = [];
  const spyFs = {
    ...fs,
    readFile: (file, ...rest) => {
      readFiles.push(file);
      return fs.readFile(file, ...rest);
    },
  };
  const fromSettings = await createPiSource({ home: fx.base, env: {}, fs: spyFs }).scan();
  assert.deepEqual([fromSettings.folder.path, fromSettings.folder.source, fromSettings.folder.records], [customDir, 'default', 1]);
  assert.ok(!readFiles.some((file) => file.endsWith('auth.json')), 'auth.json is never read');

  // PI_CODING_AGENT_SESSION_DIR wins over settings.json sessionDir.
  const win = await createPiSource({ home: fx.base, env: { PI_CODING_AGENT_SESSION_DIR: directDir } }).scan();
  assert.deepEqual([win.folder.path, win.folder.source, win.folder.records], [directDir, 'environment', 1]);
});

test('a turned-off folder counts nothing and is not read again when turned on', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(fx.file('a.jsonl'), jsonl(session('a'), message('m1')));
  const scanner = createScanner({ env: {}, home: fx.base, threads: 0 });
  assert.equal((await scanner.scan()).records.toRecords().length, 1);
  scanner.setExtraRoots({ disabled: [fx.sessions] });
  const off = await scanner.scan();
  assert.equal(off.records.toRecords().length, 0);
  assert.equal(off.files, 0);
  assert.equal(off.folders.find((folder) => folder.kind === 'pi').state, 'off');
  scanner.setExtraRoots({ disabled: [] });
  const on = await scanner.scan();
  assert.equal(on.records.toRecords().length, 1);
  assert.equal(on.changed, false, 'the cached file was not read again');

  let reads = 0;
  const countingFs = {
    ...fs,
    readdir: (...args) => {
      reads++;
      return fs.readdir(...args);
    },
  };
  const turnedOff = await createPiSource({ home: fx.base, env: {}, fs: countingFs }).scan({ disabled: [fx.sessions] });
  assert.equal(turnedOff.folder.state, 'off');
  assert.equal(reads, 0, 'a turned-off folder is not walked');
});

test('a folder that cannot be listed keeps the usage read before', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(fx.file('a.jsonl'), jsonl(session('a'), message('m1')));
  let denied = null;
  const failing = {
    ...fs,
    readdir: (dir, options) => (dir === denied ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) : fs.readdir(dir, options)),
  };
  const src = createPiSource({ home: fx.base, env: {}, fs: failing });
  await src.scan();
  for (denied of [fx.sessions, path.dirname(fx.file('a.jsonl'))]) {
    const res = await src.scan();
    assert.deepEqual([res.folder.state, res.folder.records, res.errors, res.changed], ['warning', 1, 1, false]);
  }
});

test('the scanner merges, caches, resets and drops Pi sessions', async (t) => {
  const fx = await fixture(t);
  const file = fx.file('a.jsonl');
  await fs.writeFile(file, jsonl(session('a'), message('m1')));
  const options = { env: {}, home: fx.base, cacheFile: fx.cacheFile, threads: 0 };
  const scanner = createScanner(options);
  const first = await scanner.scan();
  assert.equal(first.files, 1);
  assert.equal(first.errors, 0);
  assert.equal(first.changed, true);
  assert.deepEqual(first.sources.map((source) => source.id), [file]);
  assert.deepEqual(first.folders.find((folder) => folder.kind === 'pi'), {
    path: fx.sessions, kind: 'pi', source: 'default', state: 'ok', files: 1, records: 1, latestRecordAt: T,
  });
  const [record] = first.records.toRecords();
  assert.deepEqual([record.provider, record.project, record.sessionId, record.input, record.cacheRead], ['pi', 'app', 'a', 200, 100]);

  await scanner.flush();
  const piCache = path.join(path.dirname(fx.cacheFile), 'pi-cache-v1.json');
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(piCache, 'utf8')).files), [file]);
  const restarted = await createScanner(options).scan();
  assert.equal(restarted.changed, false);
  assert.equal(restarted.records.toRecords().length, 1);

  scanner.reset();
  const again = await scanner.scan();
  assert.equal(again.changed, true, 'reset() reads every file again');
  assert.equal(again.records.toRecords().length, 1);

  await fs.rm(file);
  const gone = await scanner.scan({ force: true });
  assert.equal(gone.files, 0);
  assert.equal(gone.records.toRecords().length, 0);
  await scanner.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(piCache, 'utf8')).files, {});
});

test('Pi scans extra folders with source extra and honors disabled per folder', async (t) => {
  const fx = await fixture(t);
  const extraAgent = path.join(fx.base, 'backup-pi-agent');
  await fs.mkdir(path.join(extraAgent, 'sessions'), { recursive: true });
  await fs.writeFile(path.join(extraAgent, 'sessions', 'e1.jsonl'), jsonl(session('e1'), message('me1')));
  const extraFlat = path.join(fx.base, 'backup-pi-flat');
  await fs.mkdir(extraFlat, { recursive: true });
  await fs.writeFile(path.join(extraFlat, 'e2.jsonl'), jsonl(session('e2'), message('me2')));
  const missing = path.join(fx.base, 'missing-pi');

  const scanner = createScanner({ env: {}, home: fx.base, threads: 0 });
  scanner.setExtraRoots({ pi: [extraAgent, extraFlat, missing] });
  const res = await scanner.scan();
  assert.equal(res.records.toRecords().length, 2);
  const extraFolders = res.folders.filter((f) => f.kind === 'pi' && f.source === 'extra');
  assert.deepEqual(
    extraFolders.map((f) => [f.path, f.state, f.records]),
    [[extraAgent, 'ok', 1], [extraFlat, 'ok', 1], [missing, 'warning', 0]],
  );

  scanner.setExtraRoots({ pi: [extraAgent, extraFlat], disabled: [extraAgent] });
  const off = await scanner.scan();
  assert.equal(off.records.toRecords().length, 1);
  assert.equal(off.folders.find((f) => f.path === extraAgent).state, 'off');
});
