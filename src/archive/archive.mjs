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

/** @import { Entry, Row, Doc, Source, Input, Saved, Snapshot, Meta, Local, Combined, View, ExcludeRow } from './types.ts' */
/** @typedef {ReturnType<typeof locations>} Roots */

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

/** @param {string} dir @returns {Generator<string>} */
function* files(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return;
    throw e;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'tasks' && entry.name !== 'subagents') yield* files(path);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}
/** @overload @param {number} path @returns {string} */
/** @overload @param {string} path @returns {string | undefined} */
/** @param {string | number} path */
function stamp(path) {
  const s =
    typeof path === 'number'
      ? fstatSync(path, { bigint: true })
      : statSync(path, { bigint: true, throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
}

// A writer can be partway through its final record. Keep a complete unterminated line.
/** @param {string} path @param {Buffer} buffer @param {Snapshot} [file] */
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

/** @param {string} path @param {string | undefined} policy @returns {ExcludeRow} */
function exclusions(path, policy) {
  if (!policy) return () => false;
  const fd = openSync(path, 'r');
  /** @type {{ sessions?: string[]; labels?: string[] }} */
  let rules;
  try {
    const data = readFileSync(fd, 'utf8');
    // The policy already selected which cached rows can be reused.
    if (stamp(fd) !== policy) throw Error('Exclusions changed during refresh. Retry.');
    rules = JSON.parse(data);
  } finally {
    closeSync(fd);
  }
  const { sessions = [], labels = [] } = rules;
  const ids = new Set(sessions);
  /** @param {string} s */
  const normalize = (s) => s.normalize('NFKC').trim().toLowerCase();
  const names = new Set(labels.map(normalize));
  /** @type {ExcludeRow} */
  const excluded = (source, id, title) =>
    ids.has(source + ':' + id) || (typeof title === 'string' && names.has(normalize(title)));
  excluded.labels = names.size;
  return excluded;
}

// Most Pi files are children. Check the latest fork title without decoding tool payloads.
/** @param {Iterable<Buffer>} stream */
function child(stream) {
  let name;
  for (const line of stream) {
    // Quotes and backslashes are frequent in nested tool JSON. Check the rarer
    // suffix first; an escaped ASCII discriminator must contain \u00XX.
    const literal = line.includes('_info"') && line.includes('"session_info"');
    if (!literal && (!line.includes('\\') || line.lastIndexOf('\\u00') < 0)) continue;
    /** @type {Entry} */
    const entry = JSON.parse(line.toString());
    if (entry.type === 'session_info') name = entry.name;
  }
  return pi.isAgentName(name);
}

/** @param {Entry} first @param {Iterable<Buffer>} stream @param {(line: Buffer) => Entry | null} [parse] */
function* records(first, stream, parse = (line) => JSON.parse(line.toString())) {
  yield first;
  for (const line of stream) yield parse(line);
}

/** @param {Input & {source: Source}} input @param {Buffer} buffer @param {string | undefined} target
 * @param {ExcludeRow} excluded @param {string} host @param {Saved} [saved] @returns {Generator<Doc>} */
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
      /** @type {Entry} */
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
      /** @param {Row} row */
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
    /** @type {Entry} */
    const first = JSON.parse(line.toString());
    const id = adapters[source].session(first, path);
    if (!id || (target && id !== target)) return;
    input.id = id;
    if (excluded(source, id)) return;
    const cwd = first.cwd ?? first.payload?.cwd;
    /** @type {ReturnType<typeof records> | (Entry | null)[]} */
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

/** @param {Roots} roots */
function inputs(roots) {
  /** @type {(Input & { version: string; offset?: number })[]} */
  const list = [];
  for (const source of /** @type {(keyof typeof adapters)[]} */ (Object.keys(adapters))) {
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

/** @param {number} fd @param {string | Buffer} data */
function write(fd, data) {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  for (let i = 0; i < buf.length; ) i += writeSync(fd, buf, i, buf.length - i);
  return buf.length;
}
/** @param {number} from @param {number} to @param {Buffer} buffer @param {number} offset @param {number} size */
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
/** @param {Snapshot} file @param {Buffer} buffer @param {string} before
 * @param {string | undefined} after @param {number} expected */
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
/** @param {Input} input @param {Buffer} buffer @param {(file: Snapshot) => Doc | undefined} read */
function snapshot(input, buffer, read) {
  const file = { fd: openSync(input.path, 'r'), crc: 0, size: 0 };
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

/** @param {Input} input @param {Saved | undefined} old @param {Buffer} buffer @param {Snapshot} file */
function appended(input, old, buffer, file) {
  if (old?.crc === undefined || !old.count) return;
  if (!unchangedPrefix(file, buffer, old.version, input.version, old.crc, true)) return;
  file.crc = old.crc;
  // An old edit still applies if a later record reuses its target ID.
  const edited = new Set(old.edited);
  const entries = [];
  for (const line of lines(input.path, buffer, file, Number(old.version.split(':')[2]))) {
    /** @type {Entry} */
    const e = JSON.parse(line.toString());
    if (e.type === 'context_edit' || e.type === 'session_info' || !e.id) return;
    if (e.type === 'message' && !edited.has(e.id) && (e.message?.role === 'user' || e.message?.role === 'assistant'))
      entries.push(e);
  }
  input.id = old.id;
  input.cwd = old.cwd;
  input.edited = old.edited;
  return { append: true, id: old.id, cwd: old.cwd, rows: pi.rows(entries) };
}

/** @param {Input} input @param {string} host @param {number} out @param {Buffer} buffer
 * @param {ExcludeRow} excluded @param {string} [target] @param {Saved} [saved] @param {number} [prior] */
function render(input, host, out, buffer, excluded, target, saved, prior) {
  let count = 0,
    size = 0,
    text = '';
  if (input.source === 'fallback') {
    for (const line of lines(input.path, buffer)) {
      /** @type {{ excerpt?: boolean; source: string; session: string }} */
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
    if (append && saved && prior !== undefined) {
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

// Recount peer rows in old combined views without rebuilding local history.
/** @param {Local | Combined} index */
function cacheVersion(index) {
  return 'inputs' in index ? 7 : 8;
}

// The index holds source metadata, edit IDs and byte ranges. Never reuse offsets from
// an interrupted/concurrent refresh against a different output inode.
/** @param {string} path @returns {((Local | Combined) & Meta) | undefined} */
function readIndex(path) {
  try {
    /** @type {(Local | Combined) & Meta} */
    const index = JSON.parse(readFileSync(path + '.meta', 'utf8'));
    if (index.version === cacheVersion(index) && index.stamp && index.stamp === stamp(path)) return index;
  } catch {
    /* Missing or stale cache. */
  }
}
/** @template {Local | Combined} T @param {string} temp @param {string} path @param {T} index */
function publish(temp, path, index) {
  const meta = { ...index, version: cacheVersion(index), stamp: stamp(temp) };
  writeFileSync(temp + '.meta', JSON.stringify(meta), { mode: 0o600 });
  renameSync(temp, path);
  renameSync(temp + '.meta', path + '.meta');
  // A missing temporary file would have failed the rename above.
  return /** @type {T & Meta} */ (meta);
}

/** @param {Roots} roots @param {string} work */
function local(roots, work) {
  const path = join(roots.cache, 'local.jsonl'),
    temp = join(work, 'local.jsonl');
  const list = inputs(roots);
  const policy = roots.exclude && stamp(roots.exclude);
  const cached = readIndex(path);
  const index = cached && 'inputs' in cached && cached.policy === policy ? cached : undefined;
  /** @param {Input} x */
  const key = (x) => x.source + ':' + x.path;
  const old = new Map(index?.host === roots.host ? index.inputs.map((x) => [key(x), x]) : []);
  /** @param {Input} x */
  const same = (x) => old.get(key(x))?.version === x.version;
  if (index?.host === roots.host && old.size === list.length && list.every(same)) return index;
  const excluded = exclusions(roots.exclude, policy);
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const out = openSync(temp, 'wx', 0o400);
  let prior,
    count = 0,
    offset = 0;
  try {
    if (old.size) prior = openSync(path, 'r');
    for (const input of list) {
      const saved = old.get(key(input));
      let entry;
      try {
        if (saved && prior !== undefined && saved.version === input.version) {
          copy(prior, out, buffer, saved.offset, saved.size);
          entry = Object.assign(input, saved);
        } else {
          entry = Object.assign(input, render(input, roots.host, out, buffer, excluded, undefined, saved, prior));
        }
      } catch (e) {
        const cause = e instanceof Error ? ('code' in e && e.code) || e.name : 'Error';
        throw Error(`Cannot read ${input.source} session: ${input.path} (${cause})`);
      }
      input.offset = offset;
      offset += entry.size;
      count += entry.count;
    }
  } finally {
    closeSync(out);
    if (prior !== undefined) closeSync(prior);
  }
  return publish(temp, path, { host: roots.host, policy, inputs: /** @type {Saved[]} */ (list), count });
}

// Treat the cached path as a hint. documents() checks the ID even after an append or move.
/** @param {Roots} roots @param {Source} source @param {string} id @returns {Generator<Input>} */
function* candidates(roots, source, id) {
  if (source === 'opencode') {
    if (stamp(roots.opencode)) yield { source, path: roots.opencode };
    return;
  }
  const index = readIndex(join(roots.cache, 'local.jsonl'));
  const known = index && 'inputs' in index
    ? index.inputs.find((x) => x.source === source && x.id === id)
    : undefined;
  if (known && known.path.startsWith(roots[source] + sep) && stamp(known.path))
    yield { source, path: known.path };
  for (const path of files(roots[source])) if (path !== known?.path) yield { source, path };
}

/** @param {Roots} roots @param {string} work @param {string} [session] @returns {View} */
export function materialize(roots, work, session) {
  if (!session) return refresh(roots, work, true);
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const [host, source, ...parts] = session.split(':');
  const id = parts.join(':');
  if (!id || (source !== 'opencode' && !Object.hasOwn(adapters, source))) throw Error('Session not found.');
  if (host !== roots.host) throw Error('Tool details are available on the session’s original host only.');
  const excluded = exclusions(roots.exclude, roots.exclude && stamp(roots.exclude));
  const path = join(work, 'session.jsonl'),
    out = openSync(path, 'wx', 0o400);
  try {
    for (const input of candidates(roots, /** @type {Source} */ (source), id)) {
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
/** @overload @param {Roots} roots @param {string} work @param {true} includePeer @returns {View} */
/** @overload @param {Roots} roots @param {string} work @param {false} [includePeer] @returns {Local & Meta} */
/** @param {Roots} roots @param {string} work */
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

/** @param {Roots} roots @param {string} work @param {Local & Meta} index */
function combinedView(roots, work, index) {
  const localPath = join(roots.cache, 'local.jsonl'),
    peer = join(roots.cache, 'peer.jsonl');
  let other = stamp(peer);
  if (!other) return { path: localPath, count: index.count };
  const path = join(roots.cache, 'global.jsonl'),
    temp = join(work, 'global.jsonl');
  const combined = readIndex(path);
  if (combined && 'local' in combined && combined.local === index.stamp && combined.peer === other)
    return { path, count: combined.count };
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
      // An atomic peer replacement can race the cache lookup above.
      other = stamp(remote);
      let unterminated = false;
      for (let n; (n = readSync(remote, buffer)); ) {
        const part = buffer.subarray(0, n);
        write(out, part);
        for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) count++;
        unterminated = part[n - 1] !== 10;
      }
      if (unterminated) count++;
    } finally {
      closeSync(remote);
    }
  } finally {
    closeSync(out);
  }
  publish(temp, path, { local: index.stamp, peer: other, count });
  return { path, count };
}
