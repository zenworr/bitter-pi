// All filesystem and JSON work runs off Pi's main thread. The cache holds prose only.
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { crc32 } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { homedir, hostname } from 'node:os';
import { join, sep } from 'node:path';
import * as pi from './pi.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import { sessions } from './opencode.mjs';

const cacheVersion = 3;
const adapters = { pi, claude, codex };
export function locations(home = homedir(), env = process.env) {
  const data = env.XDG_DATA_HOME || join(home, '.local/share');
  return {
    pi: join(env.PI_CODING_AGENT_DIR || join(home, '.pi/agent'), 'sessions'),
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'),
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'sessions'),
    opencode: join(data, 'opencode/opencode.db'),
    exclude: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'pi-global-memory/exclude.json'),
    fallback: join(data, 'pi-global-memory/fallback.jsonl'),
    cache: join(env.XDG_CACHE_HOME || join(home, '.cache'), 'pi-global-memory'),
    host: hostname(),
  };
}

function* files(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'tasks' && entry.name !== 'subagents') yield* files(path);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}
function stamp(path) {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
}

// A writer can be partway through its final record. Keep a complete unterminated line.
function* lines(path, buffer, offset = 0, input) {
  const fd = openSync(path, 'r');
  let rest = [];
  try {
    for (;;) {
      // Most excluded sessions can be identified in the first few KiB.
      const n = readSync(fd, buffer, 0, offset ? buffer.length : 8192, offset);
      offset += n;
      if (!n) {
        if (rest.length) {
          const final = Buffer.concat(rest);
          try {
            JSON.parse(final.toString());
          } catch {
            return;
          }
          yield final;
        }
        return;
      }
      const chunk = buffer.subarray(0, n);
      if (input) input.crc = crc32(chunk, input.crc);
      let start = 0,
        end;
      while ((end = chunk.indexOf(10, start)) !== -1) {
        let line = chunk.subarray(start, end);
        if (rest.length) {
          rest.push(line);
          line = Buffer.concat(rest);
          rest = [];
        }
        if (line.length) yield line;
        start = end + 1;
      }
      if (start < n) rest.push(Buffer.from(chunk.subarray(start)));
    }
  } finally {
    closeSync(fd);
  }
}

function exclusions(roots) {
  if (!roots.exclude || !stamp(roots.exclude)) return () => false;
  const { sessions = [], labels = [] } = JSON.parse(readFileSync(roots.exclude, 'utf8'));
  const ids = new Set(sessions);
  const normalize = (s) => s.normalize('NFKC').trim().toLowerCase();
  const names = new Set(labels.map(normalize));
  return (source, id, title) =>
    ids.has(source + ':' + id) || (typeof title === 'string' && names.has(normalize(title)));
}

// Most Pi files are children. Check the latest fork title without decoding tool payloads.
function child(stream) {
  let name;
  for (const line of stream) {
    if (!line.includes('"session_info"')) continue;
    const entry = JSON.parse(line.toString());
    if (entry.type === 'session_info') name = entry.name;
  }
  return pi.isAgentName(name);
}

// Preserve array positions when skipping bulky records: some harnesses use line IDs.
function* documents(input, buffer, target, excluded, checked = false) {
  const { source, path } = input;
  if (source === 'opencode') {
    yield* sessions(path, target);
    return;
  }
  const adapter = adapters[source];
  const entries = [];
  let id, cwd;
  const checksum = !target && source === 'pi' ? input : undefined;
  const stream = lines(path, buffer, 0, checksum);
  for (const line of stream) {
    const entry = JSON.parse(line.toString());
    if (!entries.length) {
      id = adapter.session(entry, path);
      if (!id || (target && id !== target)) return;
      input.id = id;
      if (excluded(source, id)) return;
      if (!checked && !target && source === 'pi' && entry.parentSession) {
        if (child(stream)) return;
        input.crc = 0;
        // Only ordinary forks need a second pass for their messages.
        yield* documents(input, buffer, target, excluded, true);
        return;
      }
      cwd = entry.cwd ?? entry.payload?.cwd;
    } else if (source === 'pi') {
      const message = entry.message;
      if (entry.type === 'message') {
        if (!target && !['user', 'assistant'].includes(message?.role)) {
          entries.push(null);
          continue;
        }
        if (Array.isArray(message?.content))
          message.content = message.content.map((b) =>
            b?.type === 'text' || (target && b?.type === 'toolCall') ? b : null,
          );
        if (message) delete message.details;
      } else if (
        entry.type !== 'session_info' &&
        entry.type !== 'context_edit' &&
        !(target && entry.type === 'custom_message' && entry.display)
      ) {
        entries.push(null);
        continue;
      }
    } else if (
      source === 'codex' &&
      (entry.type !== 'response_item' || (!target && entry.payload?.type !== 'message'))
    ) {
      entries.push(null);
      continue;
    }
    entries.push(entry);
  }
  if (id)
    yield {
      id,
      cwd,
      title: entries.findLast((e) => e?.type === 'session_info')?.name,
      rows: adapter.rows(entries, !!target),
    };
}

function inputs(roots) {
  const list = [];
  for (const source of Object.keys(adapters)) {
    for (const path of files(roots[source])) {
      const version = stamp(path);
      if (version) list.push({ source, path, version });
    }
  }
  const { opencode: path } = roots,
    db = stamp(path);
  if (db) list.push({ source: 'opencode', path, version: db + ':' + stamp(path + '-wal') });
  const fallback = roots.fallback && stamp(roots.fallback);
  if (fallback) list.push({ source: 'fallback', path: roots.fallback, version: fallback });
  return list;
}

function write(fd, data) {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  for (let i = 0; i < buf.length; ) i += writeSync(fd, buf, i, buf.length - i);
  return buf.length;
}
function copy(from, to, buffer, offset, size) {
  while (size > 0) {
    const n = readSync(from, buffer, 0, Math.min(buffer.length, size), offset);
    if (!n) throw Error('History changed during refresh. Retry.');
    write(to, buffer.subarray(0, n));
    size -= n;
    offset += n;
  }
}

// Pi appends JSONL turns. Verify the old bytes before reusing their projection:
// edits, relabeling, and rewritten files require a new pass over that session.
function appended(input, old, buffer) {
  // CRC is a fast change detector for local append-only files, not a trust check.
  if (old?.crc === undefined || !old.count || input.source !== 'pi') return;
  const [dev, ino, length] = old.version.split(':');
  const size = Number(length);
  if (
    !input.version.startsWith(dev + ':' + ino + ':') ||
    !size ||
    size >= Number(input.version.split(':')[2])
  )
    return;
  let crc = 0;
  const fd = openSync(input.path, 'r');
  try {
    for (let i = 0; i < size; ) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - i), i);
      if (!n || (i + n === size && buffer[n - 1] !== 10)) return;
      crc = crc32(buffer.subarray(0, n), crc);
      i += n;
    }
  } finally {
    closeSync(fd);
  }
  if (crc !== old.crc) return;
  const next = { crc };
  const entries = [];
  for (const line of lines(input.path, buffer, size, next)) {
    const e = JSON.parse(line.toString());
    if (e.type === 'context_edit' || e.type === 'session_info' || !e.id) return;
    if (e.type === 'message' && ['user', 'assistant'].includes(e.message?.role)) entries.push(e);
  }
  input.crc = next.crc;
  input.id = old.id;
  input.cwd = old.cwd;
  return { id: old.id, cwd: old.cwd, rows: pi.rows(entries) };
}

function render(input, host, out, buffer, excluded, target, tail) {
  let count = 0,
    size = 0,
    text = '';
  if (input.source === 'fallback') {
    for (const line of lines(input.path, buffer)) {
      const row = JSON.parse(line.toString());
      if (!row.excerpt || excluded(row.source, row.session.split(':').slice(2).join(':'))) continue;
      text += JSON.stringify(row) + '\n';
      count++;
    }
    return { size: write(out, text), count };
  }
  for (const { id, cwd, title, rows } of tail ? [tail] : documents(input, buffer, target, excluded)) {
    if (excluded(input.source, id, title)) continue;
    if (input.source === 'pi') input.cwd = cwd;
    const source = input.source,
      session = `${host}:${source}:${id}`;
    for (const row of rows) {
      text += JSON.stringify({ session, source, cwd, ...row }) + '\n';
      count++;
      if (text.length >= 128 * 1024) {
        size += write(out, text);
        text = '';
      }
    }
  }
  size += write(out, text);
  return { size, count };
}

// The index only records input fingerprints and byte ranges. Never reuse offsets from
// an interrupted/concurrent refresh against a different output inode.
function readIndex(path) {
  try {
    const index = JSON.parse(readFileSync(path + '.meta', 'utf8'));
    if (index.version === cacheVersion && index.stamp && index.stamp === stamp(path)) return index;
  } catch {
    /* Missing or stale cache. */
  }
}
function publish(temp, path, index) {
  const meta = { ...index, version: cacheVersion, stamp: stamp(temp) };
  writeFileSync(temp + '.meta', JSON.stringify(meta), { mode: 0o600 });
  renameSync(temp, path);
  renameSync(temp + '.meta', path + '.meta');
  return meta;
}

function local(roots, work) {
  const path = join(roots.cache, 'local.jsonl'),
    temp = join(work, 'local.jsonl');
  const list = inputs(roots);
  const policy = roots.exclude && stamp(roots.exclude);
  const cached = readIndex(path);
  const index = cached?.policy === policy ? cached : undefined;
  const key = (x) => x.source + ':' + x.path;
  const old = new Map(index?.host === roots.host ? index.inputs.map((x) => [key(x), x]) : []);
  const same = (x) => old.get(key(x))?.version === x.version;
  if (index?.host === roots.host && old.size === list.length && list.every(same)) return index;
  const excluded = exclusions(roots);
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const out = openSync(temp, 'wx', 0o400);
  let prior,
    count = 0,
    offset = 0;
  try {
    if (old.size) prior = openSync(path, 'r');
    for (const input of list) {
      const saved = old.get(key(input));
      try {
        if (same(input)) {
          copy(prior, out, buffer, saved.offset, saved.size);
          Object.assign(input, saved);
        } else {
          const tail = appended(input, saved, buffer);
          if (tail) copy(prior, out, buffer, saved.offset, saved.size);
          Object.assign(input, render(input, roots.host, out, buffer, excluded, undefined, tail));
          if (tail) {
            input.size += saved.size;
            input.count += saved.count;
          }
        }
      } catch (e) {
        throw Error(`Cannot read ${input.source} session: ${input.path} (${e.code || e.name})`);
      }
      input.offset = offset;
      offset += input.size;
      count += input.count;
    }
  } finally {
    closeSync(out);
    if (prior !== undefined) closeSync(prior);
  }
  return publish(temp, path, { host: roots.host, policy, inputs: list, count });
}

// Treat the cached path as a hint. documents() checks the ID even after an append or move.
function* candidates(roots, source, id) {
  if (source === 'opencode') {
    if (stamp(roots.opencode)) yield { source, path: roots.opencode };
    return;
  }
  const known = readIndex(join(roots.cache, 'local.jsonl'))?.inputs.find(
    (x) => x.source === source && x.id === id,
  );
  if (known && known.path.startsWith(roots[source] + sep) && stamp(known.path))
    yield { source, path: known.path };
  for (const path of files(roots[source])) if (path !== known?.path) yield { source, path };
}

export function materialize(roots, work, session) {
  if (!session) return refresh(roots, work, true);
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const [host, source, ...parts] = session.split(':');
  const id = parts.join(':');
  if (!id || (source !== 'opencode' && !Object.hasOwn(adapters, source))) throw Error('Session not found.');
  if (host !== roots.host) throw Error('Tool details are available on the session’s original host only.');
  const excluded = exclusions(roots);
  const path = join(work, 'session.jsonl'),
    out = openSync(path, 'wx', 0o400);
  try {
    for (const input of candidates(roots, source, id)) {
      const { count } = render(input, host, out, buffer, excluded, id);
      if (count) return { path, count };
      if (input.id === id) break;
    }
    throw Error('Session not found.');
  } finally {
    closeSync(out);
  }
}

// A transaction on an empty file gives workers and separate Pi processes the same
// crash-safe lock. Pin the snapshot before another refresh can replace it.
export function refresh(roots, work, includePeer = false) {
  const lock = new DatabaseSync(join(roots.cache, 'refresh.lock'), { timeout: 30000 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    const index = local(roots, work);
    if (!includePeer) return index;
    const result = combinedView(roots, work, index);
    const path = join(work, 'history.jsonl');
    linkSync(result.path, path);
    return { path, count: result.count };
  } finally {
    lock.close();
  }
}

function combinedView(roots, work, index) {
  const localPath = join(roots.cache, 'local.jsonl'),
    peer = join(roots.cache, 'peer.jsonl');
  const other = stamp(peer);
  if (!other) return { path: localPath, count: index.count };
  const path = join(roots.cache, 'global.jsonl'),
    temp = join(work, 'global.jsonl');
  const combined = readIndex(path);
  if (combined?.local === index.stamp && combined.peer === other) return { path, count: combined.count };
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const out = openSync(temp, 'wx', 0o400);
  let count = index.count;
  try {
    const from = openSync(localPath, 'r');
    try {
      copy(from, out, buffer, 0, statSync(localPath).size);
    } finally {
      closeSync(from);
    }
    const remote = openSync(peer, 'r');
    try {
      for (let n; (n = readSync(remote, buffer)); ) {
        const part = buffer.subarray(0, n);
        write(out, part);
        for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) count++;
      }
    } finally {
      closeSync(remote);
    }
  } finally {
    closeSync(out);
  }
  publish(temp, path, { local: index.stamp, peer: other, count });
  return { path, count };
}
