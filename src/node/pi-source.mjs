// Pi coding agent sessions (~/.pi/agent/sessions/**/*.jsonl) as a source of usage records.
// Bridged providers (claude-bridge, antigravity) already write native transcripts/DBs that their own
// sources scan, so createPiParser skips them to avoid double-counting.
// As in transcript-files.mjs, symlinked .jsonl files are resolved and symlinked directories not followed.
import fsp from 'node:fs/promises';
import os from 'node:os';
import { PI_MARKERS, createPiParser } from '../core/records.mjs';
import { NameDict } from '../core/table.mjs';
import { homeDir, isTurnedOff, pathFor } from './paths.mjs';
import { inodeOf, readTranscript, transcriptStat } from './transcript-files.mjs';

const CACHE_VERSION = 1;
const CONCURRENCY = 8;
const PI_MARKER_BYTES = PI_MARKERS.map((m) => Buffer.from(m));
const JSONL = /\.jsonl$/i;

export function createPiSource({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fs = fsp,
  names = new NameDict(),
  cacheFile = null,
} = {}) {
  const p = pathFor(platform);
  const envDir = nonEmpty(env.PI_CODING_AGENT_DIR);
  const source = envDir ? 'environment' : 'default';
  const agentDir = envDir ?? p.join(homeDir({ platform, env, home }), '.pi', 'agent');
  const dir = p.join(agentDir, 'sessions');
  let entries = new Map(); // path -> { key, offset, ctx, fileId, parser, state }
  let loaded = false;
  let dirty = false;

  return { scan, flush, reset };

  async function scan({ disabled = [] } = {}) {
    const out = { sources: [], folder: null, files: 0, errors: 0, changed: false };
    if (isTurnedOff(dir, disabled, platform)) {
      try {
        const rootStat = await fs.stat(dir);
        if (!rootStat.isDirectory()) return out;
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return out;
      }
      out.folder = status('off');
      return out;
    }
    const walked = new Set();
    const failedDirs = []; // their files keep what was read before
    if (!(await walk(dir, walked, failedDirs))) {
      if (entries.size > 0) {
        entries.clear();
        out.changed = dirty = true;
      }
      return out;
    }
    if (!loaded) {
      loaded = true;
      await loadCache();
    }
    const found = [...walked].sort();
    for (const filePath of [...entries.keys()]) {
      if (walked.has(filePath) || underAny(failedDirs, filePath, p.sep)) continue;
      entries.delete(filePath);
      out.changed = dirty = true;
    }
    if (failedDirs.length > 0) out.errors += failedDirs.length;

    await mapLimit(found, CONCURRENCY, async (filePath) => {
      const ctx = { sessionId: p.basename(filePath).replace(JSONL, ''), project: p.basename(p.dirname(filePath)) };
      const entry = entries.get(filePath);
      let stat;
      try {
        stat = transcriptStat(await fs.stat(filePath, { bigint: true }));
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (entries.delete(filePath)) out.changed = dirty = true;
          return;
        }
        out.errors++;
        return;
      }
      // A file replaced under the same name (a new inode) is read whole, even with the same mtime and size.
      const fileId = inodeOf(stat);
      const sameFile = !entry?.fileId || !fileId || entry.fileId === fileId;
      if (entry && fileId && !entry.fileId) {
        entry.fileId = fileId;
        dirty = true;
      }
      const prior = sameFile && ensureParser(entry)
        ? { key: entry.key, offset: entry.offset, consumer: entry.parser, onAdvance: (offset) => (entry.offset = offset) }
        : null;
      let result;
      try {
        result = await readTranscript({
          fs,
          file: { path: filePath, kind: 'pi', ctx, compressed: false },
          stat,
          prior,
          markers: PI_MARKER_BYTES,
          open: (f, state) => createPiParser(f.ctx, state, { names }),
        });
      } catch {
        out.errors++;
        return;
      }
      if (result.status === 'unchanged') return;
      if (result.status === 'gone') {
        if (result.missing) out.errors++;
        if (entries.delete(filePath)) out.changed = dirty = true;
        return;
      }
      if (result.status === 'read') {
        if (result.error) out.errors++;
        entries.set(filePath, {
          key: result.key,
          offset: result.offset,
          ctx,
          fileId,
          parser: result.consumer,
          state: result.state,
        });
        out.changed = dirty = true;
      }
    });

    const seenKeys = new Set();
    let records = 0;
    let latestAt = -Infinity;
    for (const [filePath, entry] of entries) {
      if (!ensureParser(entry)) continue;
      const table = entry.parser.table();
      out.sources.push({ id: filePath, table });
      for (let i = 0; i < table.length; i++) {
        const key = table.keys[i];
        if (key !== undefined) {
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
        }
        records++;
        if (table.ms[i] > latestAt) latestAt = table.ms[i];
      }
    }
    out.files = out.sources.length;
    const message = out.errors ? 'Some Pi session files could not be read' : null;
    out.folder = status(message ? 'warning' : records ? 'ok' : 'empty', {
      files: out.files,
      records,
      latestRecordAt: latestAt > -Infinity ? new Date(latestAt).toISOString() : null,
      ...(message ? { message } : {}),
    });
    return out;
  }

  function reset() {
    if (entries.size > 0) dirty = true;
    entries = new Map();
    loaded = true;
  }

  async function flush() {
    if (!cacheFile || !dirty) return;
    dirty = false;
    const files = {};
    for (const [filePath, entry] of entries) {
      files[filePath] = {
        key: entry.key,
        offset: entry.offset,
        ctx: entry.ctx,
        fileId: entry.fileId,
        state: entry.parser ? entry.parser.state() : entry.state,
      };
    }
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(p.dirname(cacheFile), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, files }));
      await fs.rename(tmp, cacheFile);
    } catch (error) {
      dirty = true;
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function loadCache() {
    if (!cacheFile) return;
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (raw?.version !== CACHE_VERSION || !isObject(raw.files)) return;
    for (const [filePath, entry] of Object.entries(raw.files)) {
      if (!isCacheEntry(entry)) continue;
      entries.set(filePath, { key: entry.key, offset: entry.offset, ctx: entry.ctx, fileId: typeof entry.fileId === 'string' ? entry.fileId : null, parser: null, state: entry.state });
    }
  }

  function ensureParser(entry) {
    if (!entry) return false;
    if (entry.parser) return true;
    try {
      entry.parser = createPiParser(entry.ctx, entry.state, { names });
      entry.state = null;
      return true;
    } catch {
      return false;
    }
  }

  // False when `current` does not exist.
  async function walk(current, found, failedDirs) {
    let list;
    try {
      list = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
      failedDirs.push(current);
      return true;
    }
    for (const item of list) {
      const full = p.join(current, item.name);
      if (item.isDirectory()) await walk(full, found, failedDirs);
      else if (JSONL.test(item.name)) found.add(item.isSymbolicLink() ? await fs.realpath(full).catch(() => full) : full);
    }
    return true;
  }

  function status(state, fields) {
    return { path: dir, kind: 'pi', source, state, files: 0, records: 0, latestRecordAt: null, ...fields };
  }
}

function isCacheEntry(entry) {
  return (
    isObject(entry) &&
    (typeof entry.key === 'string' || entry.key === null) &&
    Number.isSafeInteger(entry.offset) &&
    entry.offset >= 0 &&
    isObject(entry.ctx) &&
    isObject(entry.state)
  );
}

function underAny(dirs, file, sep) {
  return dirs.some((dir) => file.startsWith(dir.endsWith(sep) ? dir : dir + sep));
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(lanes);
}

function nonEmpty(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
