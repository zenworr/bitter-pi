'use strict';
const { createWriteStream } = require('node:fs');
const { rm } = require('node:fs/promises');
const { privateDir } = require('../shared/disk.cjs');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
/** @import { Writable } from 'node:stream' */
/** @import { JobOutput, OutputStream } from './types.ts' */

/** @param {JobOutput} x @param {unknown} error */
function failed(x, error) {
  x.file = undefined;
  x.incomplete = true;
  x.fileError = error instanceof Error ? error.message : String(error);
}

// One private directory per session. Tests inject a failing writable to exercise backpressure.
/** @param {{open?: (path: string, options: {mode: number, flags: 'wx'}) => Writable}} [options] */
function outputFiles({ open = createWriteStream } = {}) {
  /** @type {string | undefined} */ let dir;
  /** @param {string} id */
  function path(id) {
    dir ??= privateDir('jobs');
    return join(dir, `${id}-${randomBytes(4).toString('hex')}.log`);
  }
  /** @param {string} [file] */
  async function remove(file) {
    if (file) await rm(file, { force: true });
  }
  return {
    /** @param {JobOutput} x @returns {OutputStream} */
    stream(x) {
      /** @type {Writable} */ let s;
      try {
        x.file = path(x.id);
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
        void remove(partial).catch(console.error);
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
    remove,
    async clear() {
      const old = dir;
      dir = undefined;
      if (old) await rm(old, { recursive: true, force: true });
    },
  };
}

module.exports = { outputFiles };
