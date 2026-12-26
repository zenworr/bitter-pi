'use strict';
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { appendTail } = require('./output.cjs');
const { later, cancel } = require('./timer.cjs');
/** @import { JobProcess, JobReason, OutputStream } from './types.ts' */

// A clean host exit can bypass session shutdown. Share one synchronous fallback
// across sessions and module reloads, only while detached groups are live.
function exitRegistry() {
  /** @type {Set<() => void>} */ const active = new Set();
  return { active, exit() { for (const kill of active) kill(); } };
}

/** @param {() => void} kill */
function track(kill) {
  const key = Symbol.for('bitter-pi:jobs:exit:v1');
  /** @type {ReturnType<typeof exitRegistry>} */
  const shared = Reflect.get(process, key) ?? exitRegistry();
  if (!shared.active.size) {
    Reflect.set(process, key, shared);
    process.on('exit', shared.exit);
  }
  shared.active.add(kill);
  return () => {
    if (shared.active.delete(kill) && !shared.active.size) {
      process.off('exit', shared.exit);
      Reflect.deleteProperty(process, key);
    }
  };
}

/**
 * @param {JobProcess} j @param {string} command @param {string} cwd
 * @param {number | undefined} timeout @param {() => void} onChange
 * @param {() => void} onDone @param {OutputStream} out @param {boolean} [input] @param {NodeJS.ProcessEnv} [env]
 */
function run(j, command, cwd, timeout, onChange, onDone, out, input = false, env) {
  /** @type {string | undefined} */ let dir;
  function removeScript() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
  function start() {
    command = 'exec 2>&1; ' + command;
    let args = ['-c', command];
    // Avoid Linux's argument limit. Sourcing preserves bash -c's $0 and empty positional args.
    if (Buffer.byteLength(command) > 65536) {
      dir = mkdtempSync(join(tmpdir(), 'pi-background-'));
      const script = join(dir, 'command.sh');
      writeFileSync(script, 'unset __pi_background_script\n' + command, { mode: 0o600 });
      args = ['-c', '__pi_background_script=$1; set --; . "$__pi_background_script"', 'bash', script];
    }
    return spawn('bash', args, { cwd, env, detached: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  }
  /** @type {ReturnType<typeof start>} */ let child;
  try {
    child = start();
  } catch (e) {
    j.exitCode = null;
    removeScript();
    throw e;
  }

  /** @type {NodeJS.Timeout | undefined} */ let drain;
  /** @type {NodeJS.Timeout | undefined} */ let quiet;
  /** @type {JobReason | undefined} */ let reason;
  /** @type {string | undefined} */ let cleanupError;
  if (child.stdin) {
    const pipe = child.stdin;
    function closed() { j.write = undefined; }
    pipe.on('error', closed); // EPIPE is normal when the reader exits first.
    pipe.once('close', closed);
    j.write = async (text, signal) => {
      signal?.throwIfAborted();
      if (!pipe.writable) throw Error('Bash input is closed. Input was not submitted.');
      if (text === null) { closed(); pipe.end(); return; }
      if (pipe.writableNeedDrain) throw Error('Bash input is full. Input was not submitted.');
      await new Promise((resolve, reject) => {
        const abort = () => reject(Error('Interrupted. The input may still be delivered.'));
        signal?.addEventListener('abort', abort, { once: true });
        pipe.write(text, 'utf8', error => {
          signal?.removeEventListener('abort', abort);
          if (error) reject(Error(`${error.message}. Some input may already have reached the job.`, { cause: error }));
          else resolve(undefined);
        });
      });
    };
  }
  let killed = false;
  let darwinDone = false;
  function kill() {
    if (!child.pid || darwinDone) return;
    // On macOS a dying child can wake Bash before the group kill reaches it.
    const darwin = process.platform === 'darwin';
    if (darwin) {
      try { process.kill(-child.pid, 'SIGSTOP'); } catch { /* Still attempt SIGKILL. */ }
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
      if (darwin) {
        // Guard against a stopped member surviving the first group signal.
        // Sweep now, not after the leader exits and its group ID can be reused.
        darwinDone = true;
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && typeof e.code === 'string')) return;
      // Darwin can return EPERM when the first pass left only zombies.
      if (e.code === 'ESRCH') darwinDone = darwin;
      else if (!darwinDone || e.code !== 'EPERM') cleanupError ??= e.code;
    }
  }
  // The host can exit before the asynchronous 'spawn' event.
  const untrack = child.pid ? track(kill) : undefined;
  function finishGroup() {
    cancel(deadline);
    j.stop = undefined;
    clearTimeout(quiet);
    quiet = undefined;
    untrack?.();
    kill();
  }
  function cutOff() {
    j.incomplete = true;
    finishGroup();
  }
  j.stop = why => {
    if (quiet) { reason = why; cutOff(); return true; }
    if (killed || child.exitCode !== null || child.signalCode !== null || j.state === 'draining') return false;
    killed = true;
    j.write = undefined;
    reason = why;
    j.state = 'stopping';
    // Closing stdin first can wake a blocked reader and run its EOF handler.
    kill();
    child.stdin?.destroy();
    onChange();
    return true;
  };
  child.once('spawn', () => {
    j.startedAt = Date.now();
    if (!killed) j.state = 'running';
    onChange();
  });
  // Preserve exact bytes and pause each pipe independently when disk writes fall behind.
  for (const pipe of [child.stdout, child.stderr]) {
    if (!pipe) continue;
    pipe.on('data', (/** @type {Buffer} */ chunk) => {
      quiet?.refresh();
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
    j.error = e.code === 'ENOENT' && !existsSync(cwd) ? e.message + ': missing working directory ' + cwd : e.message;
  });
  child.once('exit', () => {
    j.write = undefined;
    child.stdin?.destroy();
    // Bash can exit before a process substitution finishes writing. Wait for
    // EOF or 100 ms of quiet, within the existing 500 ms drain window.
    if (killed || child.signalCode) finishGroup();
    else quiet = setTimeout(cutOff, 100).unref();
    j.state = 'draining';
    onChange();
    drain = setTimeout(() => {
      j.incomplete = true;
      if (quiet) finishGroup();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 500).unref();
  });
  child.once('close', async (code, signal) => {
    if (quiet) finishGroup();
    removeScript();
    cancel(deadline);
    clearTimeout(drain);
    await out.close();
    j.state = 'finished';
    // A stopped writer can outlive a successful shell. The job did not exit normally.
    j.exitCode = reason ? null : (child.exitCode ?? code);
    j.signal = child.signalCode ?? signal;
    j.reason = cleanupError ? 'cleanup_error' : (reason ?? (signal ? 'signal' : 'exit'));
    j.endedAt = Date.now();
    j.stop = undefined;
    if (cleanupError) j.error = 'Could not stop the job\'s processes: ' + cleanupError;
    onDone();
  });
  const deadline = timeout ? later(() => j.stop?.('timeout'), timeout * 1000) : undefined;
}

module.exports = { run };
