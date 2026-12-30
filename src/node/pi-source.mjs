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
  const homePath = homeDir({ platform, env, home });
  const envSessionDir = nonEmpty(env.PI_CODING_AGENT_SESSION_DIR);
  const envDir = nonEmpty(env.PI_CODING_AGENT_DIR);
  const source = envSessionDir || envDir ? 'environment' : 'default';
  const agentDir = envDir ?? p.join(homePath, '.pi', 'agent');
  const defaultDir = envSessionDir ?? p.join(agentDir, 'sessions');
  let activeDir = defaultDir;
  let entries = new Map(); // path -> { key, offset, ctx, fileId, parser, state }
  let loaded = false;
  let dirty = false;

  return { scan, flush, reset };

  async function resolveDir() {
    if (envSessionDir) return { dir: envSessionDir, missing: false };
    let list;
    try {
      list = await fs.readdir(agentDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { dir: defaultDir, missing: true };
      return { dir: activeDir, error };
    }
    if (!list.some((entry) => entry.name === 'settings.json' && (entry.isFile() || entry.isSymbolicLink()))) {
      return { dir: defaultDir, missing: false };
    }
    try {
      const raw = JSON.parse(await fs.readFile(p.join(agentDir, 'settings.json'), 'utf8'));
      const custom = nonEmpty(raw?.sessionDir);
      if (custom) return { dir: expandSessionDir(custom, agentDir, homePath, p), missing: false };
    } catch {}
    return { dir: defaultDir, missing: false };
  }

  async function scan({ disabled = [], extra = [] } = {}) {
    const out = { sources: [], folder: null, folders: [], files: 0, errors: 0, changed: false };
    const extraList = Array.isArray(extra) ? extra.filter((entry) => typeof entry === 'string' && entry) : [];
    const walked = new Set();
    const failedDirs = [];
    const disabledDirs = [];
    const rootResults = [];
    let defaultActive = false;
    let defaultMissing = false;

    const dirTurnedOff = async (target) => {
      try {
        const rootStat = await fs.stat(target);
        return rootStat.isDirectory() ? 'off' : 'missing';
      } catch (error) {
        return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'off';
      }
    };

    let dir = activeDir;
    if (isTurnedOff(dir, disabled, platform)) {
      const state = await dirTurnedOff(dir);
      if (state === 'off') {
        disabledDirs.push(dir);
        out.folder = status('off', undefined, dir);
        out.folders.push(out.folder);
      } else {
        defaultMissing = true;
      }
    } else {
      if (!envSessionDir) {
        const resolved = await resolveDir();
        if (resolved.missing) {
          activeDir = defaultDir;
          defaultMissing = true;
        } else if (resolved.error) {
          out.errors++;
          defaultActive = true;
          rootResults.push({ path: dir, source, files: new Set(), failed: [], error: true, missing: false });
        } else {
          dir = resolved.dir;
          activeDir = dir;
          if (isTurnedOff(dir, disabled, platform)) {
            const state = await dirTurnedOff(dir);
            if (state === 'off') {
              disabledDirs.push(dir);
              out.folder = status('off', undefined, dir);
              out.folders.push(out.folder);
            } else {
              defaultMissing = true;
            }
          } else {
            defaultActive = true;
          }
        }
      } else {
        defaultActive = true;
      }
    }

    if (defaultActive && !rootResults.length) {
      const localFound = new Set();
      const localFailed = [];
      const exists = await walk(dir, localFound, localFailed);
      if (!exists) {
        defaultMissing = true;
      } else {
        for (const filePath of localFound) walked.add(filePath);
        for (const failed of localFailed) failedDirs.push(failed);
        rootResults.push({ path: dir, source, files: localFound, failed: localFailed, error: localFailed.length > 0, missing: false });
      }
    }

    for (const extraDir of extraList) {
      if (isTurnedOff(extraDir, disabled, platform)) {
        disabledDirs.push(extraDir);
        rootResults.push({ fixedStatus: status('off', undefined, extraDir, 'extra') });
        continue;
      }
      const extraFound = new Set();
      const extraFailed = [];
      try {
        const st = await fs.stat(extraDir);
        if (!st.isDirectory()) {
          out.errors++;
          rootResults.push({ fixedStatus: status('warning', { message: 'Not a folder' }, extraDir, 'extra') });
          continue;
        }
        const sessionsSub = p.join(extraDir, 'sessions');
        let walkRoot = extraDir;
        try {
          if ((await fs.stat(sessionsSub)).isDirectory()) walkRoot = sessionsSub;
        } catch {}
        await walk(walkRoot, extraFound, extraFailed);
        for (const filePath of extraFound) walked.add(filePath);
        for (const failed of extraFailed) failedDirs.push(failed);
        rootResults.push({ path: extraDir, source: 'extra', files: extraFound, failed: extraFailed, error: extraFailed.length > 0, missing: false });
      } catch (error) {
        out.errors++;
        const msg = error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'Folder not found' : `Cannot open folder (${error?.code ?? 'error'})`;
        rootResults.push({ fixedStatus: status('warning', { message: msg }, extraDir, 'extra') });
      }
    }

    if (defaultMissing && !rootResults.length && !out.folders.length) {
      if (entries.size > 0) {
        entries.clear();
        out.changed = dirty = true;
      }
      return out;
    }

    const hasActiveExtra = rootResults.some((r) => !r.fixedStatus || r.fixedStatus.state !== 'off');
    if (!loaded && hasActiveExtra) {
      loaded = true;
      await loadCache();
    }
    const isDisabledPath = (filePath) => underAny(disabledDirs, filePath, p.sep);
    const found = [...walked].sort();
    for (const filePath of [...entries.keys()]) {
      if (walked.has(filePath) || underAny(failedDirs, filePath, p.sep) || isDisabledPath(filePath)) continue;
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

    const tablesByPath = new Map();
    for (const [filePath, entry] of entries) {
      if (isDisabledPath(filePath) && !walked.has(filePath)) continue;
      if (!ensureParser(entry)) continue;
      const table = entry.parser.table();
      out.sources.push({ id: filePath, table });
      tablesByPath.set(filePath, table);
    }
    out.files = out.sources.length;

    const countTables = (paths) => {
      const seenKeys = new Set();
      let records = 0;
      let latestAt = -Infinity;
      for (const filePath of paths) {
        const table = tablesByPath.get(filePath);
        if (!table) continue;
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
      return { records, latestAt };
    };

    for (const root of rootResults) {
      if (root.fixedStatus) {
        out.folders.push(root.fixedStatus);
        continue;
      }
      const activePaths = new Set(root.files);
      if (root.failed.length) {
        for (const filePath of tablesByPath.keys()) {
          if (underAny(root.failed, filePath, p.sep)) activePaths.add(filePath);
        }
      }
      const { records, latestAt } = root.error && !root.files.size && !root.failed.length
        ? countTables(tablesByPath.keys())
        : countTables(activePaths);
      const message = root.error || out.errors && root.source !== 'extra' && !extraList.length ? 'Some Pi session files could not be read' : null;
      const entryStatus = status(message ? 'warning' : records ? 'ok' : 'empty', {
        files: activePaths.size,
        records,
        latestRecordAt: latestAt > -Infinity ? new Date(latestAt).toISOString() : null,
        ...(message ? { message } : {}),
      }, root.path, root.source);
      if (root.source !== 'extra') out.folder = entryStatus;
      out.folders.push(entryStatus);
    }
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

  function status(state, fields, folderPath = activeDir, folderSource = source) {
    return { path: folderPath, kind: 'pi', source: folderSource, state, files: 0, records: 0, latestRecordAt: null, ...fields };
  }
}

function expandSessionDir(raw, agentDir, homePath, p) {
  if (/^~[\\/]/.test(raw)) return p.join(homePath, raw.slice(2));
  if (raw === '~') return homePath;
  return p.isAbsolute(raw) ? raw : p.resolve(agentDir, raw);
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
