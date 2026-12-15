// All filesystem and JSON work runs off Pi's main thread. The cache holds prose only.
import {
  closeSync,
  fstatSync,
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

const cacheVersion = 5;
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
  const s =
    typeof path === 'number'
      ? fstatSync(path, { bigint: true })
      : statSync(path, { bigint: true, throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
}

// A writer can be partway through its final record. Keep a complete unterminated line.
function* lines(path, buffer, file, offset = 0) {
  const fd = file?.fd ?? openSync(path, 'r');
  const limit = file?.size ?? Infinity;
  let rest = [];
  try {
    for (;;) {
      // Most excluded sessions can be identified in the first few KiB.
      const length = Math.min(offset ? buffer.length : 8192, limit - offset);
      const n = length && readSync(fd, buffer, 0, length, offset);
      if (!n && file && offset < limit) throw Error('Session shortened during read.');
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
      if (file) file.crc = crc32(chunk, file.crc);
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
    if (!file) closeSync(fd);
  }
}

function exclusions(roots) {
  if (!roots.exclude || !stamp(roots.exclude)) return () => false;
  const { sessions = [], labels = [] } = JSON.parse(readFileSync(roots.exclude, 'utf8'));
  const ids = new Set(sessions);
  const normalize = (s) => s.normalize('NFKC').trim().toLowerCase();
  const names = new Set(labels.map(normalize));
  const excluded = (source, id, title) =>
    ids.has(source + ':' + id) || (typeof title === 'string' && names.has(normalize(title)));
  excluded.labels = names.size;
  return excluded;
}

// Most Pi files are children. Check the latest fork title without decoding tool payloads.
function child(stream) {
  let name;
  for (const line of stream) {
    if (!line.includes('"session_info"') && !line.includes('\\u')) continue;
    const entry = JSON.parse(line.toString());
    if (entry.type === 'session_info') name = entry.name;
  }
  return pi.isAgentName(name);
}

function* records(first, stream, parse = (line) => JSON.parse(line.toString())) {
  yield first;
  for (const line of stream) yield parse(line);
}

function* documents(input, buffer, target, excluded, host, saved) {
  const { source, path } = input;
  if (source === 'opencode') {
    yield* sessions(path, target);
    return;
  }
  if (source === 'pi') {
    const doc = snapshot(input, buffer, (file) => {
      const tail = appended(input, saved, buffer, file);
      if (tail) return tail;
      // A late edit or rename invalidates reuse, not the pinned byte range.
      file.crc = 0;
      let stream = lines(path, buffer, file);
      const line = stream.next().value;
      if (!line) return;
      const first = JSON.parse(line.toString());
      const id = pi.session(first, path);
      if (!id || (target && id !== target)) return;
      input.id = id;
      if (excluded(source, id)) return;
      let forkCrc;
      if (!target && first.parentSession) {
        if (child(stream)) return;
        forkCrc = file.crc;
        file.crc = 0;
        stream = lines(path, buffer, file);
        stream.next(); // Header already parsed above.
      }
      const cwd = first.cwd ?? first.payload?.cwd;
      const session = host + ':pi:' + id;
      const encode = (row) => Buffer.from(JSON.stringify({ session, source, cwd, ...row }) + '\n');
      const entries = records(first, stream, target ? undefined : pi.prose);
      const doc = pi.project(entries, !!target, target ? encode : undefined);
      if (forkCrc !== undefined && forkCrc !== file.crc) throw Error('Fork rewritten during read.');
      if (doc.edited.size) input.edited = [...doc.edited];
      return { id, cwd, ...doc };
    });
    if (doc) yield doc;
    return;
  }
  const stream = lines(path, buffer);
  for (const line of stream) {
    const first = JSON.parse(line.toString());
    const id = adapters[source].session(first, path);
    if (!id || (target && id !== target)) return;
    input.id = id;
    if (excluded(source, id)) return;
    const cwd = first.cwd ?? first.payload?.cwd;
    let entries = records(first, stream);
    let title;
    if (source === 'claude' && excluded.labels) {
      entries = Array.from(entries);
      title = entries.findLast((e) => e?.type === 'session_info')?.name;
    } else if (first.type === 'session_info') title = first.name;
    yield { id, cwd, title, rows: adapters[source].rows(entries, !!target) };
    return;
  }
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

// Verify the exact prefix, never just a matching inode and a larger size.
function unchangedPrefix(file, buffer, before, after, expected, requireNewline = false) {
  const [dev, ino, length] = before.split(':');
  const size = Number(length);
  if (!after?.startsWith(dev + ':' + ino + ':') || size >= Number(after.split(':')[2])) return false;
  let crc = 0;
  for (let i = 0; i < size; ) {
    const n = readSync(file.fd, buffer, 0, Math.min(buffer.length, size - i), i);
    if (!n || (requireNewline && i + n === size && buffer[n - 1] !== 10)) return false;
    crc = crc32(buffer.subarray(0, n), crc);
    i += n;
  }
  return crc === expected;
}

// Pin one descriptor and byte range for prefix validation, fork checks and
// projection. A concurrent append belongs to the next view, not this CRC.
function snapshot(input, buffer, read) {
  const file = { fd: openSync(input.path, 'r'), crc: 0 };
  try {
    input.version = stamp(file.fd);
    file.size = Number(input.version.split(':')[2]);
    const result = read(file);
    if (!result) return;
    const after = stamp(input.path);
    if (after !== input.version && !unchangedPrefix(file, buffer, input.version, after, file.crc))
      throw Error('Session rewritten during read.');
    input.crc = file.crc;
    return result;
  } finally {
    closeSync(file.fd);
  }
}

function appended(input, old, buffer, file) {
  if (old?.crc === undefined || !old.count) return;
  if (!unchangedPrefix(file, buffer, old.version, input.version, old.crc, true)) return;
  file.crc = old.crc;
  // An old edit still applies if a later record reuses its target ID.
  const edited = new Set(old.edited);
  const entries = [];
  for (const line of lines(input.path, buffer, file, Number(old.version.split(':')[2]))) {
    const e = JSON.parse(line.toString());
    if (e.type === 'context_edit' || e.type === 'session_info' || !e.id) return;
    if (e.type === 'message' && !edited.has(e.id) && ['user', 'assistant'].includes(e.message?.role)) entries.push(e);
  }
  input.id = old.id;
  input.cwd = old.cwd;
  input.edited = old.edited;
  return { append: true, id: old.id, cwd: old.cwd, rows: pi.rows(entries) };
}

function render(input, host, out, buffer, excluded, target, saved, prior) {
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
  const docs = documents(input, buffer, target, excluded, host, saved);
  for (const { id, cwd, title, rows, append } of docs) {
    if (excluded(input.source, id, title)) continue;
    if (append) {
      copy(prior, out, buffer, saved.offset, saved.size);
      size = saved.size;
      count = saved.count;
    }
    if (input.source === 'pi') input.cwd = cwd;
    const source = input.source,
      session = `${host}:${source}:${id}`;
    for (const row of rows) {
      if (Buffer.isBuffer(row)) {
        size += write(out, row);
        count++;
        continue;
      }
      text += JSON.stringify({ session, source, cwd, ...row }) + '\n';
      count++;
      // A Unicode row widens its whole batch during UTF-8 conversion.
      if (text.length >= 8 * 1024) {
        size += write(out, text);
        text = '';
      }
    }
  }
  size += write(out, text);
  return { size, count };
}

// The index holds source metadata, edit IDs and byte ranges. Never reuse offsets from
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
          Object.assign(input, render(input, roots.host, out, buffer, excluded, undefined, saved, prior));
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
