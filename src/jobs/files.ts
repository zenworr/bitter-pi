import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { privateDir } from '../shared/disk.ts';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import type { JobOutput, OutputStream } from './types.ts';

function failed(x: JobOutput, error: unknown) {
  x.file = undefined;
  x.incomplete = true;
  x.fileError = error instanceof Error ? error.message : String(error);
}

// One private directory per session. Tests inject a failing writable to exercise backpressure.
function outputFiles({ open = createWriteStream }: {open?: (path: string, options: {mode: number, flags: 'wx'}) => Writable} = {}) {
  let dir: string | undefined;
  function path(id: string) {
    dir ??= privateDir('jobs');
    return join(dir, `${id}-${randomBytes(4).toString('hex')}.log`);
  }
  async function remove(file?: string) {
    if (file) await rm(file, { force: true });
  }
  return {
    stream(x: JobOutput): OutputStream {
      let s: Writable;
      try {
        x.file = path(x.id);
        s = open(x.file, { mode: 0o600, flags: 'wx' });
      } catch (e) {
        failed(x, e);
        return { write: () => true, onDrain() {}, close: async () => {} };
      }
      // A failed stream never drains. Resume both pipes and don't advertise a partial file.
      const waiting: (() => void)[] = [];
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
      const closed: Promise<void> = new Promise(resolve => s.once('close', resolve));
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

export { outputFiles };
