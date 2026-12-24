// All filesystem and JSON work runs off Pi's main thread. The cache holds prose only.
import {
  closeSync,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { crc32 } from 'node:zlib';
import { hash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { homedir, hostname } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pi from './pi.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import { sessions } from './opencode.mjs';

/** @import { Entry, Row, Doc, Source, Input, Saved, Snapshot, Meta, Local, Combined, View, ExcludeRow } from './types.ts' */
/** @typedef {ReturnType<typeof locations>} Roots */

const adapters = { pi, claude, codex };
export function locations(home = homedir(), env = process.env) {
  const data = env.XDG_DATA_HOME || join(home, '.local/share');
  // Expand Pi's own variables as Pi does.
  /** @param {string} path */
  const expand = (path) => path === '~' || path.startsWith('~/') ? join(home, path.slice(1))
    : path.startsWith('file://') ? fileURLToPath(path) : path;
  const custom = env.PI_CODING_AGENT_SESSION_DIR;
  return {
    pi: custom ? expand(custom) : join(expand(env.PI_CODING_AGENT_DIR || join(home, '.pi/agent')), 'sessions'),
    // Pi reads a custom session directory without descending into it.
    flat: !!custom,
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'),
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'sessions'),
    opencode: join(data, 'opencode/opencode.db'),
    exclude: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'pi-global-memory/exclude.json'),
    cache: join(env.XDG_CACHE_HOME || join(home, '.cache'), 'pi-global-memory'),
    host: hostname(),
  };
}

// Profiles can link to the same sessions. Cache the real location, so they share
// entries and a link that moves can't reach the paths cached under its old target.
/** @param {string} dir */
function resolve(dir) {
  try {
    return realpathSync(dir);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return;
    throw e;
  }
}

/** @param {string} dir @param {boolean} [flat] @returns {Generator<string>} */
function* files(dir, flat) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return;
    throw e;
  }
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  for (const entry of entries) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) {
      if (!flat && entry.name !== 'tasks' && entry.name !== 'subagents') yield* files(path);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}
// A rewrite can preserve size and mtime. Only omit ctime for published files:
// adding or removing a reader's hard link changes their ctime.
/** @overload @param {number} path @returns {string} */
/** @overload @param {string} path @param {boolean} [published] @returns {string | undefined} */
/** @param {string | number} path */
function stamp(path, published = false) {
  const s = typeof path === 'number'
    ? fstatSync(path, { bigint: true })
    : statSync(path, { bigint: true, throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` + (published ? '' : ':' + s.ctimeNs);
}

// A writer can be partway through its final record. Keep a complete unterminated line.
// A peer is a completed export: copy the bytes we validate, including empty or partial lines.
/** @param {Buffer} buffer @param {Snapshot} file @param {number} [peerOutput] */
function* lines(buffer, file, offset = 0, peerOutput) {
  const { fd, size: limit } = file;
  let rest = [];
  for (;;) {
    // Most excluded sessions can be identified in the first few KiB.
    const length = Math.min(offset ? buffer.length : 8192, limit - offset);
    const n = length && readSync(fd, buffer, 0, length, offset);
    if (!n && offset < limit) throw Error((peerOutput === undefined ? 'The file' : 'The file peer.jsonl') + ' was shortened while Archive was reading it. Retry.');
    offset += n;
    if (!n) {
      if (rest.length) {
        const final = Buffer.concat(rest);
        if (peerOutput !== undefined) { yield final; return; }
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
    if (peerOutput !== undefined) write(peerOutput, chunk);
    else file.crc = crc32(chunk, file.crc);
    let start = 0,
      end;
    while ((end = chunk.indexOf(10, start)) !== -1) {
      let line = chunk.subarray(start, end);
      if (rest.length) {
        rest.push(line);
        line = Buffer.concat(rest);
        rest = [];
      }
      if (line.length || peerOutput !== undefined) yield line;
      start = end + 1;
    }
    if (start < n) rest.push(Buffer.from(chunk.subarray(start)));
  }
}

// A rule that cannot match would silently export what it was meant to hide.
/** @param {string} problem */
const badRules = (problem) =>
  Error(`exclude.json ${problem}. Correct pi-global-memory/exclude.json in your config folder, then retry.`);

/** @param {unknown} rules @returns {{ sessions: string[]; labels: string[] }} */
function checked(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw badRules('must contain a JSON object');
  const { sessions = [], labels = [], ...rest } = /** @type {Record<string, unknown>} */ (rules);
  /** @param {unknown} list */
  const strings = (list) => Array.isArray(list) && list.every((x) => typeof x === 'string');
  if (Object.keys(rest).length || !strings(sessions) || !strings(labels))
    throw badRules('may contain only "sessions" and "labels", each an array of strings');
  const ids = /** @type {string[]} */ (sessions);
  if (!ids.every((id) => /^(?:[^:]+:)?(?:pi|claude|codex|opencode):./s.test(id)))
    throw badRules('has an invalid "sessions" entry. Use source:id or host:source:id, where source is pi, claude, codex or opencode');
  return { sessions: ids, labels: /** @type {string[]} */ (labels) };
}

/** @param {Roots} roots @returns {{excluded: ExcludeRow; policy?: string}} */
function exclusions({ exclude: path, host }) {
  const before = path && stamp(path);
  if (!before) return { excluded: () => false };
  const fd = openSync(path, 'r');
  let rules;
  let policy;
  try {
    const data = readFileSync(fd, 'utf8');
    if (stamp(fd) !== before) throw Error('exclude.json changed while Archive was reading it. Retry.');
    // An in-place policy edit can preserve both size and modification time.
    policy = hash('sha256', data);
    rules = JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError) throw badRules('contains invalid JSON');
    throw error;
  } finally {
    closeSync(fd);
  }
  const { sessions, labels } = checked(rules);
  const ids = new Set(sessions);
  /** @param {string} s */
  const normalize = (s) => s.normalize('NFKC').trim().toLowerCase();
  const names = new Set(labels.map(normalize));
  /** @type {ExcludeRow} */
  const excluded = (source, id, title) =>
    ids.has(`${source}:${id}`) || ids.has(`${host}:${source}:${id}`) ||
    (typeof title === 'string' && names.has(normalize(title)));
  return { excluded, policy };
}

/** @param {Buffer} line @returns {Entry} */
const decode = (line) => JSON.parse(line.toString());

/** @param {Entry | undefined} first @param {Iterable<Buffer>} stream @param {(line: Buffer) => Entry | null} parse */
function* records(first, stream, parse) {
  if (first !== undefined) yield first;
  for (const line of stream) yield parse(line);
}

/** @typedef {{ id?: string; row: Row }[]} Prose */
// Budget the visible text, not the much larger provider and tool payloads.
// Spill dense projections to a second pass instead of retaining the log.
/** @param {number} size */
const allowance = (size) => Math.max(512 * 1024, Math.min(32 * 2 ** 20, size / 32));

/** @param {Prose} prose @param {Entry} entry @param {number} number @param {number} budget */
function collect(prose, entry, number, budget) {
  for (const row of pi.project(entry, false, number)) {
    budget -= 128 + 2 * (row.id.length + (row.parentId?.length ?? 0) + (row.timestamp?.length ?? 0) + (row.text?.length ?? 0));
    if (!(budget > 0)) { prose.length = 0; return 0; }
    prose.push({ id: entry.id, row });
  }
  return budget;
}

/** @param {Prose} prose @param {Set<string>} edited */
function* visible(prose, edited) {
  for (const { id, row } of prose) if (!id || !edited.has(id)) yield row;
}

/** @param {Entry} first @param {Iterable<Buffer>} stream @param {(line: Buffer) => Entry | null} parse
 * @param {number} budget */
function inspect(first, stream, parse, budget) {
  /** @type {(Entry | null)[]} */
  const pending = [first];
  /** @type {Prose} */
  const prose = [];
  let number = 1;
  const info = pi.metadata(records(first, stream, (line) => {
    if (budget > 0) {
      const entry = parse(line);
      if (parse === pi.prose) {
        number++;
        if (entry) budget = collect(prose, entry, number, budget);
      } else {
        budget -= entry ? line.length + 8 : 8;
        if (budget > 0) pending.push(entry);
      }
      return entry;
    }
    // Candidate filter only: the second pass parses every record. An
    // escaped ASCII discriminator must contain \u00XX.
    if (line.includes('_edit"') || (line.includes('_info"') && line.includes('"session_info"')) ||
        (line.includes('\\') && line.lastIndexOf('\\u00') >= 0)) return parse(line);
    return null;
  }));
  return { ...info, pending: budget > 0 ? pending : undefined,
    rows: budget > 0 && parse === pi.prose ? visible(prose, info.edited) : undefined };
}

/** @param {Input} input @param {Buffer} buffer @param {string | undefined} target
 * @param {ExcludeRow} excluded @param {Saved} [saved] @returns {Generator<Doc>} */
function* documents(input, buffer, target, excluded, saved) {
  const { source, path } = input;
  if (source === 'opencode') {
    yield* sessions(path, target);
    return;
  }
  // Pin the same descriptor and byte range across metadata, projection and
  // prefix validation. Concurrent appends belong to the next view.
  const fd = openSync(path, 'r');
  try {
    const version = input.version = stamp(fd);
    const file = { fd, crc: 0, size: Number(version.split(':')[2]) };
    const tail = source === 'pi' ? appended(input, saved, buffer, file) : undefined;
    let expected = tail?.expected;
    if (tail) yield tail;
    else {
      file.crc = 0;
      const stream = lines(buffer, file);
      let first, skipped = false;
      for (;;) {
        const line = stream.next().value;
        if (!line) return;
        if (source !== 'pi') {
          first = decode(line);
          break;
        }
        first = pi.decode(line);
        if (first) break;
        skipped = true;
      }
      const id = adapters[source].session(first, path);
      if (!id || (target && id !== target)) return;
      input.id = id;
      if (excluded(source, id)) return;
      const cwd = first.cwd ?? first.payload?.cwd;
      if (source !== 'pi') yield { id, cwd, rows: adapters[source].rows(records(first, stream, decode), !!target) };
      else {
        const parse = target ? pi.decode : pi.prose;
        const fork = first.parentSession && !target;
        const replay = skipped || fork || (target && file.size > buffer.length);
        const budget = target ? buffer.length : allowance(file.size);
        const info = inspect(first, stream, parse, replay ? 0 : budget);
        if (fork && info.child) return;
        const { title, edited } = info;
        if (edited.size) input.edited = [...edited];
        /** @type {Iterable<Entry | null>} */
        let entries;
        if (info.pending) entries = info.pending;
        else {
          expected = file.crc;
          file.crc = 0;
          const again = lines(buffer, file);
          // Replay leading damage too so line IDs keep their original positions.
          if (!skipped) again.next();
          entries = records(skipped ? undefined : first, again, parse);
        }
        if (info.child || excluded(source, id, title)) {
          for (const _ of entries) { /* Validate excluded records and the pinned range too. */ }
        } else yield { id, cwd, title, rows: info.rows ?? pi.rows(entries, !!target, edited) };
      }
    }
    if (expected !== undefined && expected !== file.crc) throw Error('The file was rewritten while Archive was reading it. Retry.');
    const after = stamp(path);
    if (after !== version && !unchangedPrefix(file, buffer, version, after, file.crc))
      throw Error('The file was rewritten while Archive was reading it. Retry.');
    if (source === 'pi') input.crc = file.crc;
  } finally {
    closeSync(fd);
  }
}

// JSON.parse errors can quote transcript contents.
/** @param {Input} input @param {unknown} error */
function unreadable(input, error) {
  const prefix = `Archive could not read the ${input.source} session at ${input.path}: `;
  if (error instanceof SyntaxError) return SyntaxError(prefix + 'Invalid session record. Repair or restore the file, then retry.');
  return Error(`${prefix}${error instanceof Error ? error.message : error}`);
}

/** @param {Roots} roots */
function inputs(roots) {
  /** @type {(Input & { version: string; offset?: number })[]} */
  const list = [];
  for (const source of /** @type {(keyof typeof adapters)[]} */ (Object.keys(adapters))) {
    const root = resolve(roots[source]);
    if (!root) continue;
    for (const path of files(root, source === 'pi' && roots.flat)) {
      const version = stamp(path);
      if (version) list.push({ source, path, version });
    }
  }
  // SQLite keeps the WAL beside the real database, not beside a link to it.
  const path = resolve(roots.opencode);
  const db = path && stamp(path);
  if (db) list.push({ source: 'opencode', path, version: db + ':' + stamp(path + '-wal') });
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
    if (!n) throw Error('The Archive cache changed during the export. Retry.');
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

/** @param {Input} input @param {Saved | undefined} old @param {Buffer} buffer @param {Snapshot} file */
function appended(input, old, buffer, file) {
  if (old?.crc === undefined || !old.count) return;
  if (!unchangedPrefix(file, buffer, old.version, input.version, old.crc, true)) return;
  file.crc = old.crc;
  // Inspect the entire tail before copying any prior rows. Replay large
  // tails from the same descriptor instead of holding all the messages.
  const offset = Number(old.version.split(':')[2]);
  let budget = allowance(file.size - offset);
  /** @type {Prose} */
  const prose = [];
  for (const line of lines(buffer, file, offset)) {
    const e = pi.decode(line);
    if (!e) continue;
    if (e.type === 'context_edit' || e.type === 'session_info' || !e.id) return;
    if (budget > 0) budget = collect(prose, e, 0, budget); // Every appended entry has an ID.
  }
  const expected = file.crc;
  if (budget <= 0) file.crc = old.crc;
  input.id = old.id;
  input.cwd = old.cwd;
  input.edited = old.edited;
  const edited = new Set(old.edited);
  const rows = budget > 0 ? visible(prose, edited) : pi.rows(records(undefined, lines(buffer, file, offset), pi.prose), false, edited);
  return { append: true, id: old.id, cwd: old.cwd, rows, expected };
}

/** @param {Input} input @param {string} host @param {number} out @param {Buffer} buffer @param {Buffer} batch
 * @param {ExcludeRow} excluded @param {string} [target] @param {Saved} [saved] @param {number} [prior] */
function render(input, host, out, buffer, batch, excluded, target, saved, prior) {
  let count = 0,
    size = 0,
    used = 0;
  const docs = documents(input, buffer, target, excluded, saved);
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
      const line = JSON.stringify({ session, source, cwd, ...row }) + '\n';
      count++;
      // A Unicode row must not widen the whole batch. Each UTF-16 code
      // unit needs at most three bytes, even for surrogate pairs.
      if (used + line.length * 3 > batch.length) {
        size += write(out, batch.subarray(0, used));
        used = 0;
      }
      if (line.length * 3 > batch.length) size += write(out, line);
      else used += batch.write(line, used);
    }
  }
  size += write(out, batch.subarray(0, used));
  return { size, count };
}

const cacheVersion = 11;

// The index holds source metadata, edit IDs and byte ranges. Never reuse offsets from
// an interrupted/concurrent refresh against a different output inode.
/** @param {string} path @returns {((Local | Combined) & Meta) | undefined} */
function readIndex(path) {
  try {
    /** @type {(Local | Combined) & Meta} */
    const index = JSON.parse(readFileSync(path + '.meta', 'utf8'));
    if (index.version === cacheVersion && index.stamp && index.stamp === stamp(path, true)) return index;
  } catch {
    /* Missing or stale cache. */
  }
}
/** @template {Local | Combined} T @param {string} temp @param {string} path @param {T} index */
function publish(temp, path, index) {
  const meta = { ...index, version: cacheVersion, stamp: stamp(temp, true) };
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
  const { excluded, policy } = exclusions(roots);
  const cached = readIndex(path);
  const index = cached && 'inputs' in cached && cached.policy === policy ? cached : undefined;
  /** @param {Input} x */
  const key = (x) => x.source + ':' + x.path;
  const previous = index?.host === roots.host ? index.inputs : [];
  if (index?.host === roots.host && previous.length === list.length && list.every((x, i) => {
    const old = previous[i];
    return x.version === old.version && x.source === old.source && x.path === old.path;
  })) return index;
  const old = new Map(previous.map((x) => [key(x), x]));
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const batch = Buffer.allocUnsafe(64 * 1024);
  const out = openSync(temp, 'wx', 0o400);
  let prior,
    start = 0,
    pending = 0,
    count = 0,
    offset = 0;
  try {
    if (old.size) prior = openSync(path, 'r');
    for (const input of list) {
      const saved = old.get(key(input));
      let entry;
      try {
        // Adjacent unchanged sessions share a copy, but deleted ranges must never leak across a gap.
        const reuse = saved && saved.version === input.version;
        if (pending && prior !== undefined && (!reuse || saved.offset !== start + pending)) {
          copy(prior, out, buffer, start, pending);
          pending = 0;
        }
        if (reuse) {
          if (!pending) start = saved.offset;
          pending += saved.size;
          entry = Object.assign(input, saved);
        } else {
          entry = Object.assign(input, render(input, roots.host, out, buffer, batch, excluded, undefined, saved, prior));
        }
      } catch (e) {
        throw unreadable(input, e);
      }
      input.offset = offset;
      offset += entry.size;
      count += entry.count;
    }
    if (pending && prior !== undefined) copy(prior, out, buffer, start, pending);
  } finally {
    closeSync(out);
    if (prior !== undefined) closeSync(prior);
  }
  return publish(temp, path, { host: roots.host, policy, inputs: /** @type {Saved[]} */ (list), count });
}

// IDs can repeat across projects, so every file counts. An unchanged file's indexed
// ID saves opening it; documents() checks the rest.
/** @param {Roots} roots @param {Source} source @param {string} id @returns {Generator<Input>} */
function* candidates(roots, source, id) {
  const root = resolve(roots[source]);
  if (!root) return;
  if (source === 'opencode') {
    yield { source, path: root };
    return;
  }
  const index = readIndex(join(roots.cache, 'local.jsonl'));
  /** @type {Map<string, string>} */
  const unrelated = new Map();
  if (index && 'inputs' in index) {
    for (const x of index.inputs) if (x.source === source && x.id !== id) unrelated.set(x.path, x.version);
  }
  for (const path of files(root, source === 'pi' && roots.flat)) {
    const version = unrelated.get(path);
    if (version && version === stamp(path)) continue;
    yield { source, path };
  }
}

/** @param {Roots} roots @param {string} work @param {string} [session] @returns {View} */
export function materialize(roots, work, session) {
  if (!session) return refresh(roots, work, true);
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const batch = Buffer.allocUnsafe(64 * 1024);
  const [host, source, ...parts] = session.split(':');
  const id = parts.join(':');
  if (!id || (source !== 'opencode' && !Object.hasOwn(adapters, source))) throw Error('Session not found. Use the full session value from an Archive export (host:source:id).');
  if (host !== roots.host) throw Error('Tool calls and results are only available on the original host. Ask Pi to use Archive on the computer that saved this session.');
  const { excluded } = exclusions(roots);
  const path = join(work, 'session.jsonl'),
    out = openSync(path, 'wx', 0o400);
  try {
    let count = 0, damaged;
    for (const input of candidates(roots, /** @type {Source} */ (source), id)) {
      let result;
      try {
        result = render(input, host, out, buffer, batch, excluded, id);
      } catch (e) {
        const error = unreadable(input, e);
        if (input.id || !(e instanceof SyntaxError)) throw error;
        // Without an ID this may be unrelated. Report it only if nothing matches.
        damaged ??= error;
        continue;
      }
      if (!result.count) continue;
      if (count) throw Error(`Multiple ${source} sessions use the ID "${id}", so Archive cannot tell which one to open. To search messages across sessions, omit the session field.`);
      count = result.count;
    }
    if (!count) throw damaged ?? Error('Session not found. It may be deleted, empty, excluded or a subagent session.');
    return { path, count };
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
  // SQLite sleeps between lock probes. Keep native waits short for worker cancellation;
  // retry only admission, with no deadline or replay of a refresh.
  const lock = new DatabaseSync(join(roots.cache, 'refresh.lock'), { timeout: 50 });
  try {
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (e) {
        if (!(e instanceof Error && 'errcode' in e && e.errcode === 5)) throw e; // SQLITE_BUSY
      }
    }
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
  const path = join(roots.cache, 'global.jsonl'),
    temp = join(work, 'global.jsonl');
  let other = stamp(peer);
  if (!other) {
    rmSync(path, { force: true });
    rmSync(path + '.meta', { force: true });
    return { path: localPath, count: index.count };
  }
  const cached = readIndex(path);
  const combined = cached && 'local' in cached ? cached : undefined;
  if (combined?.local === index.stamp && combined.peer === other)
    return { path, count: index.count + combined.peerCount };
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const out = openSync(temp, 'wx', 0o400);
  let peerCount = 0;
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
      const size = Number(other.split(':')[2]);
      if (combined?.peer === other) {
        copy(remote, out, buffer, 0, size);
        peerCount = combined.peerCount;
      } else {
        const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        for (const line of lines(buffer, { fd: remote, size, crc: 0 }, 0, out)) {
          try {
            JSON.parse(utf8.decode(line));
          } catch {
            throw Error(`Invalid JSON in peer.jsonl at row ${peerCount + 1}. Replace pi-global-memory/peer.jsonl in your cache folder with a new export from the other computer.`);
          }
          peerCount++;
        }
      }
      if (stamp(remote) !== other) throw Error('The file peer.jsonl changed while Archive was reading it. Retry.');
    } finally {
      closeSync(remote);
    }
  } finally {
    closeSync(out);
  }
  publish(temp, path, { local: index.stamp, peer: other, peerCount });
  return { path, count: index.count + peerCount };
}
