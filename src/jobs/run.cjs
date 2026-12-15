'use strict';
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { appendTail } = require('./output.cjs');
const { later, cancel } = require('./timer.cjs');
/** @import { JobProcess, JobReason, OutputStream } from './types.ts' */

/**
 * @param {JobProcess} j @param {string} command @param {string} cwd
 * @param {number | undefined} timeout @param {() => void} onChange
 * @param {() => void} onDone @param {OutputStream} out
 */
function run(j, command, cwd, timeout, onChange, onDone, out) {
  /** @type {string | undefined} */ let dir;
  function removeScript() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
  function start() {
    let args = ['-c', command];
    // Avoid Linux's argument limit. Sourcing preserves bash -c's $0 and empty positional args.
    if (Buffer.byteLength(command) > 65536) {
      dir = mkdtempSync(join(tmpdir(), 'pi-background-'));
      const script = join(dir, 'command.sh');
      writeFileSync(script, 'unset __pi_background_script\n' + command, { mode: 0o600 });
      args = ['-c', '__pi_background_script=$1; set --; . "$__pi_background_script"', 'bash', script];
    }
    return spawn('bash', args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  /** @type {ReturnType<typeof start>} */ let child;
  try {
    child = start();
  } catch (e) {
    removeScript();
    throw e;
  }

  /** @type {NodeJS.Timeout | undefined} */ let drain;
  /** @type {JobReason | undefined} */ let reason;
  /** @type {string | undefined} */ let cleanupError;
  let killed = false;
  function kill() {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (e) {
      if (e instanceof Error && 'code' in e && typeof e.code === 'string' && e.code !== 'ESRCH')
        cleanupError = e.code;
    }
  }
  j.stop = why => {
    if (killed || child.exitCode !== null || child.signalCode !== null || j.state === 'draining') return false;
    killed = true;
    reason = why;
    j.state = 'stopping';
    kill();
    onChange();
    return true;
  };
  child.once('spawn', () => {
    if (!killed) j.state = 'running';
    onChange();
  });
  // Preserve exact bytes and pause each pipe independently when disk writes fall behind.
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.on('data', (/** @type {Buffer} */ chunk) => {
      appendTail(j, chunk);
      if (!out.write(chunk)) {
        pipe.pause();
        out.onDrain(() => pipe.resume());
      }
    });
  }
  child.once('error', (/** @type {NodeJS.ErrnoException} */ e) => {
    removeScript();
    reason = 'start_error';
    j.error = e.code ?? 'spawn failed';
  });
  child.once('exit', () => {
    cancel(deadline);
    kill();
    j.state = 'draining';
    onChange();
    drain = setTimeout(() => {
      j.incomplete = true;
      child.stdout.destroy();
      child.stderr.destroy();
    }, 500).unref();
  });
  child.once('close', async (code, signal) => {
    removeScript();
    cancel(deadline);
    clearTimeout(drain);
    await out.close();
    j.state = 'finished';
    j.exitCode = child.exitCode ?? code;
    j.signal = child.signalCode ?? signal;
    j.reason = cleanupError ? 'cleanup_error' : (reason ?? (signal ? 'signal' : 'exit'));
    j.endedAt = Date.now();
    j.stop = undefined;
    if (cleanupError) j.error = cleanupError;
    onDone();
  });
  const deadline = timeout ? later(() => j.stop?.('timeout'), timeout * 1000) : undefined;
}

module.exports = { run };
