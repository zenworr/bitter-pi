'use strict';
const { rm, writeFile } = require('node:fs/promises');
const { privateDir } = require('./disk.cjs');
const { join } = require('node:path');

/** @param {string} dir */
const discard = dir => rm(dir, { recursive: true, force: true });

// Each caller owns its exports until the end of its run. A reset also waits for
// unfinished writes, so a late completion can't leave a file behind.
/** @param {string} name */
function snapshots(name) {
  /** @type {Set<Promise<{dir: string, path: string, count: number}>>} */
  const files = new Set();
  /** @type {AbortController | undefined} */
  let controller;

  /** @param {(path: string, signal: AbortSignal) => Promise<number>} fill @param {AbortSignal} [signal] */
  async function create(fill, signal) {
    const run = (controller ??= new AbortController()).signal;
    const active = signal ? AbortSignal.any([signal, run]) : run;
    active.throwIfAborted();
    const file = Promise.resolve().then(async () => {
      const dir = privateDir(name);
      try {
        const path = join(dir, `${name}.jsonl`);
        const count = await fill(path, active);
        active.throwIfAborted();
        return { dir, path, count };
      } catch (error) {
        await discard(dir);
        throw error;
      }
    });
    files.add(file);
    try {
      const { path, count } = await file;
      return { path, count };
    } catch (error) {
      files.delete(file);
      throw error;
    }
  }
  return {
    create,
    /** @param {Iterable<object>} rows @param {AbortSignal} [signal] */
    write(rows, signal) {
      return create(async (path, active) => {
        let count = 0;
        function* chunks() {
          let chunk = '';
          for (const row of rows) {
            chunk += JSON.stringify(row) + '\n';
            count++;
            if (chunk.length >= 65536) { yield chunk; chunk = ''; }
          }
          if (chunk) yield chunk;
        }
        await writeFile(path, chunks(), { flag: 'wx', mode: 0o400, signal: active });
        return count;
      }, signal);
    },
    async reset() {
      if (!controller) return;
      controller.abort();
      controller = undefined;
      const pending = Array.from(files, file => file.then(({ dir }) => discard(dir), () => {}));
      files.clear();
      await Promise.all(pending);
    },
  };
}
module.exports = { snapshots };
