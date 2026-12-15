'use strict';
const { mkdtempSync, createWriteStream, rmSync } = require('node:fs');
const { writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
/** @import { Writable } from 'node:stream' */
/** @import { Artifact, OutputStream } from './types.ts' */

/** @param {Artifact} x @param {unknown} error */
function failed(x, error) {
  x.file = undefined;
  x.fileError = error instanceof Error ? error.message : String(error);
}

// One private directory per session. Tests inject a failing writable to exercise backpressure.
/** @param {{open?: (path: string, options: {mode: number, flags: 'wx'}) => Writable}} [options] */
function outputFiles({ open = createWriteStream } = {}) {
  /** @type {string | undefined} */ let dir;
  /** @param {string} id @param {string} ext */
  function path(id, ext) {
    dir ??= mkdtempSync(join(tmpdir(), 'pi-background-'));
    return join(dir, `${id}-${randomBytes(4).toString('hex')}${ext}`);
  }
  /** @param {string} [file] */
  function remove(file) {
    if (file) rmSync(file, { force: true });
  }
  return {
    /** @param {Artifact} x @returns {OutputStream} */
    stream(x) {
      /** @type {Writable} */ let s;
      try {
        x.file = path(x.id, '.log');
        s = open(x.file, { mode: 0o600, flags: 'wx' });
      } catch (e) {
        failed(x, e);
        return { write: () => true, onDrain() {}, close: async () => {} };
      }
      // A failed stream never drains. Resume both pipes and don't advertise a partial file.
      /** @type {(() => void)[]} */ const waiting = [];
      function resume() {
        for (const f of waiting.splice(0)) f();
      }
      s.on('drain', resume);
      s.on('error', e => {
        const partial = x.file;
        failed(x, e);
        resume();
        remove(partial);
      });
      /** @type {Promise<void>} */
      const closed = new Promise(resolve => s.once('close', resolve));
      return {
        write: chunk => !x.fileError && s.writable ? s.write(chunk) : true,
        onDrain(f) {
          if (x.fileError || s.destroyed) return f();
          waiting.push(f);
        },
        close() {
          if (!s.destroyed) s.end();
          return closed;
        },
      };
    },
    /** @param {Artifact} x @param {string} text */
    async save(x, text) {
      try {
        x.file = path(x.id, text.trimStart().startsWith('{') ? '.json' : '.txt');
        await writeFile(x.file, text, { mode: 0o600, flag: 'wx' });
      } catch (e) {
        remove(x.file);
        failed(x, e);
      }
    },
    remove,
    clear() {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    },
  };
}

module.exports = { outputFiles };
