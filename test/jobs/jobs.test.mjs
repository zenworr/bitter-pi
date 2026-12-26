import { listing as jobRows } from "../shared/listing.mjs";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { setup } from './harness.mjs';

async function until(get, matches) {
  const end = Date.now() + 5000;
  let value;
  do {
    value = await get();
    if (matches(value)) return value;
    await delay(10);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + JSON.stringify(value));
}

test('a job runs once and repeated waits return its complete output and exit code', async t => {
  const p = await setup(t);
  const id = await p.start('echo once >> count; printf ready; while ! test -f go; do sleep .02; done; printf done >&2; exit 7');
  const a = await until(() => p.read(id), r => r.output === 'ready');
  assert.equal(a.state, 'running');
  assert.equal(a.completedAt, undefined);
  assert.deepEqual(await p.read(id), a);
  const pending = p.end(id);
  await writeFile(join(p.cwd, 'go'), '');
  const b = await pending;
  assert.equal(b.durationMs, b.completedAt - b.startedAt);
  assert.deepEqual([b.exitCode, b.output, b.signal], [7, 'readydone', null]);
  assert.deepEqual(await p.end(id), b);
  assert.equal((await p.end(await p.start('wc -l < count'))).output.trim(), '1');
});

test('timeouts leave work and notice settings alone; invalid selections never partially collect', async t => {
  const p = await setup(t);
  const id = await p.start('printf ready; exec sleep 60', { notify: true });
  const start = Date.now();
  const result = await p.call('wait', { completionOf: id, timeout_ms: 100 });
  assert.ok(Date.now() - start >= 95);
  assert.equal(result.event, 'timeout');
  assert.equal(result.results[0].notice, 'enabled');
  const done = await p.start('printf done', { notify: true });
  await t.waitFor(async () => assert.equal((await p.rows()).find(r => r.id === done)?.notice, 'pending'));
  for (const args of [{ completionOf: [done, 'wrong'] }, { mode: 'all' }, { messageFrom: id, completionOf: done }, {completionOf: []}])
    await assert.rejects(p.call('wait', args));
  const { message } = await p.call('wait', { messageFrom: done });
  assert.equal(message.completion.output, 'done');
  assert.equal(message.completion.state, 'finished');
  assert.equal((await p.end(done)).notice, 'sent');
  assert.equal((await p.call('wait', { messageFrom: done })).event, 'closed');
});

test('concurrent waits are independent and unregister on success and abort', async t => {
  const p = await setup(t);
  const id = await p.start('printf ready; exec sleep 60');
  await until(() => p.read(id), r => r.output === 'ready');
  const wait = signal => p.read(id, 5000, signal);
  await assert.rejects(wait(AbortSignal.abort()), {name:'AbortError'});
  const c = new AbortController();
  const readers = [wait(c.signal), wait(c.signal), wait(c.signal)];
  assert.equal(getEventListeners(c.signal, 'abort').length, 3);
  await p.cancel(id);
  assert.deepEqual((await Promise.all(readers)).map(r => r.output), ['ready','ready','ready']);
  assert.equal(getEventListeners(c.signal, 'abort').length, 0);
});

test("aborting a read leaves the job and other readers alone", async (t) => {
  const p = await setup(t);
  const id = await p.start("exec sleep 60");
  const wait = (signal) =>
    p.read(id, 5000, signal);
  const { signal } = new AbortController();
  const pending = wait(signal);
  for (let i = 0; i < 3; i++) {
    const ctrl = new AbortController();
    const aborted = wait(ctrl.signal);
    setImmediate(() => ctrl.abort());
    await assert.rejects(aborted, { name: "AbortError" });
    assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
  }
  assert.equal((await p.read(id)).state, "running");
  await p.cancel(id);
  assert.equal((await pending).reason, "cancelled");
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("large output: a result shows Pi's 50 KB tail, the file holds all of it, non-ASCII intact", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    "head -c 3000000 /dev/zero | tr '\\0' x; printf '🐈ok'",
  );
  const r = await p.end(id);
  assert.equal(r.bytes, 3000006);
  assert.deepEqual(await p.read(id, 0), r);
  assert.ok(Buffer.byteLength(r.output) <= 50 * 1024);
  assert.ok(r.output.endsWith("🐈ok"));
  assert.equal(r.truncated, true);
  const full = await readFile(r.outputFile, "utf8");
  assert.equal(Buffer.byteLength(full), 3000006);
  assert.ok(full.endsWith("x🐈ok"));
  assert.equal((await stat(r.outputFile)).mode & 0o777, 0o600);
});

test("a short log over Pi's line limit retains the full private output file", async (t) => {
  const p = await setup(t);
  const r = await p.end(await p.start("printf 'line %s\\n' {1..3000}"));
  const text = Array.from({ length: 3000 }, (_, i) => "line " + (i + 1) + "\n").join("");
  assert.ok(r.bytes < 50 * 1024);
  assert.equal(r.bytes, Buffer.byteLength(text));
  assert.equal(r.truncated, true);
  assert.equal(r.output, text.trimEnd().split("\n").slice(-2000).join("\n"));
  assert.equal(await readFile(r.outputFile, "utf8"), text);
  assert.equal((await stat(r.outputFile)).mode & 0o777, 0o600);
});

test('only active jobs notifying the main session can justify a cache refresh', async t => {
  const p = await setup(t, { isIdle: () => true });
  const id = await p.start('exec sleep 60', { notify: true });
  assert.deepEqual(await p.warm(), { action: 'warm' });
  assert.equal(await p.warm({ missCost: 0.06 }), undefined);
  assert.equal(await p.warm({ action: 'warm' }), undefined);
  assert.equal(await p.warm({ continuationProbability: 1 }), undefined);
  await p.cancel(id);
  assert.equal(await p.warm(), undefined);
  await p.end(id);
  assert.equal(await p.warm(), undefined);
});

test("cancel signals the group; silent jobs leave warming to Pi", async (t) => {
  const p = await setup(t);
  assert.equal(await p.warm(), undefined);
  const id = await p.start("sleep 60 & printf '%s\\n' $!; wait");
  const sibling = await p.start("exec sleep 60");
  const { output } = await until(
    () => p.read(id),
    (r) => /^\d+\n$/.test(r.output),
  );
  const child = Number(output);
  assert.equal(await p.warm(), undefined);
  assert.deepEqual(await p.cancel(id), { id });
  const result = await p.end(id);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.reason, "cancelled");
  assert.equal(await p.warm(), undefined);
  await p.cancel(sibling);
  await p.end(sibling);
  assert.equal(await p.warm(), undefined);
  if (process.platform === "linux") {
    await until(
      async () => {
        try {
          return (await readFile("/proc/" + child + "/stat", "utf8")).split(
            ") ",
          )[1][0];
        } catch (e) {
          // Linux can reap the process between opening stat and reading it.
          if (e.code === "ENOENT" || e.code === "ESRCH") return "gone";
          throw e;
        }
      },
      (state) => state === "gone" || state === "Z",
    );
  }
});

test("a descendant in another group cannot hold the handle open", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'const s=require("node:child_process").spawn("sleep",["15"],{stdio:"inherit",detached:true});console.log(s.pid);s.unref()'; exit 7`,
  );
  const pid = Number(
    (
      await until(
        () => p.read(id),
        (r) => Number(r.output.trim()) > 0,
      )
    ).output,
  );
  t.after(() => {
    try {
      process.kill(pid);
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  });
  const result = await p.end(id);
  assert.equal(result.exitCode, 7);
  assert.equal(result.outputIncomplete, true);
  process.kill(pid, 0);
  assert.equal(await p.warm(), undefined);
});

test("exit drains a final burst before returning the terminal status", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'process.stdout.write("A".repeat(262144) + "FINAL")'`,
  );
  const r = await p.end(id);
  assert.equal(r.bytes, 262149);
  assert.ok(r.output.endsWith("FINAL"));
  assert.equal(
    await readFile(r.outputFile, "utf8"),
    "A".repeat(262144) + "FINAL",
  );
});

test("failed launch becomes a terminal result", async (t) => {
  const p = await setup(t);
  const { id } = await p.call(
    "job_run",
    { command: "true" },
    join(p.cwd, "missing"),
  );
  const r = await p.end(id);
  assert.equal(r.reason, "start_error");
  assert.match(r.error, /ENOENT/);
  assert.ok(r.error.includes(join(p.cwd, "missing")));
  assert.equal(await p.warm(), undefined);
});

test('abandoning a launch and shutting down both release waiters and logs', async t => {
  const p = await setup(t);
  const first = p.manager.appendCustomEntry('first', {});
  for (const event of ['session_tree', 'session_shutdown']) {
    p.manager.appendCustomEntry('here', {});
    const id = await p.start('printf live; exec sleep 60', { notify: true });
    const r = await until(() => p.read(id), r => r.output === 'live');
    assert.deepEqual(await p.warm(), { action: 'warm' });
    const { signal } = new AbortController();
    const waiting = assert.rejects(p.read(id, 5000, signal), /branch|disconnected/);
    if (event === 'session_tree') p.manager.branch(first);
    await p.emit(event);
    assert.equal(await p.warm(), undefined);
    await waiting;
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    await assert.rejects(stat(r.outputFile), { code: 'ENOENT' });
    await assert.rejects(p.read(id), /branch|Unknown/);
  }
});

test("job timeout kills the group, preserves output and allows collection to suppress the notice", async (t) => {
  const p = await setup(t);
  const { id } = await p.call("job_run", {
    command: "printf ready; exec sleep 60", timeoutSeconds: 1, notify: true,
  });
  const r = await p.end(id);
  assert.equal(r.state, "finished");
  assert.equal(r.reason, "timeout");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.exitCode, null);
  assert.equal(r.output, "ready");
  assert.equal(r.notice, 'off');
  assert.equal((await p.call('wait', { timeout_ms: 0 })).event, 'timeout');
  assert.deepEqual(await p.cancel(id), { id });
});

test("every tool result stays within Pi's 50 KB, even with escaping and long labels", async (t) => {
  const p = await setup(t);
  // Quotes double in JSON; a long label adds more.
  const { id } = await p.call("job_run", {
    command: `node -e 'process.stdout.write("\\"".repeat(51200))'`,
    label: "L".repeat(200000),
  });
  const read = await p.end(id);
  assert.ok(read.output.endsWith('"'));
  assert.ok(Buffer.byteLength(JSON.stringify({ event: 'ready', results: [read] })) <= 50 * 1024);
  assert.equal(read.truncated, true);
  assert.ok(read.outputFile);
  assert.equal((await readFile(read.outputFile, "utf8")).length, 51200);
  const list = await p.call('processes', {});
  assert.ok(Buffer.byteLength(JSON.stringify(list)) <= 50 * 1024);
  const row = jobRows(list).find(r => r.id === id);
  assert.equal(row.bytes, 51200);
  assert.equal(row.output, undefined);
  assert.equal(row.name, 'L'.repeat(200000));
});

test("streaming previews never split a UTF-8 character", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'const b=Buffer.from("a🐈b"); process.stdout.write(b.subarray(0,3)); setTimeout(()=>process.stdout.write(b.subarray(3)),300)'`,
  );
  const a = await until(
    () => p.read(id),
    (r) => r.output === "a",
  );
  const r = await p.end(id);
  assert.equal(a.output, "a");
  assert.equal(r.output, "a🐈b");
});

test("a slow disk pauses the job instead of buffering its output in memory", async (t) => {
  const p = await setup(t);
  const id = await p.start("head -c 30000000 /dev/zero");
  const before = process.memoryUsage().rss;
  const r = await p.end(id);
  assert.equal((await stat(r.outputFile)).size, 30000000);
  // Output went to disk, not to memory (generous bound: tail is 200 KB).
  assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024);
});

test('input is opt-in, ordered UTF-8; empty text is not EOF and EOF is not termination', async t => {
  const p = await setup(t);
  const id = await p.start('cat; echo EOF; while ! test -e go; do sleep .01; done', { stdin: true });
  await Promise.all(['猫', '', 'pear\n', 'end'].map(s => p.send(id, s)));
  assert.equal((await p.read(id)).state, 'running');
  await p.send(id, null);
  await assert.rejects(p.send(id, 'late'), /closed|accept/);
  const r = await until(() => p.read(id), r => r.output.includes('EOF'));
  assert.equal(r.output, '猫pear\nendEOF\n');
  assert.equal(r.state, 'running');
  await writeFile(join(p.cwd, 'go'), '');
  assert.equal((await p.end(id)).exitCode, 0);
  const separate = await p.start('cat');
  await assert.rejects(p.send(separate, 'no input'), /closed|accept/);
  assert.equal((await p.end(separate)).output, '');
});

test('stopping a job signals the group before closing stdin can wake a reader', async t => {
  const p = await setup(t);
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const id = await p.start('read -r line || echo EOF', { stdin: true });
  const child = spawn.mock.calls[0].this;
  const kill = process.kill;
  let closed;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === -child.pid && signal === 'SIGKILL') closed ??= child.stdin.destroyed;
    return kill(pid, signal);
  });
  await p.cancel(id);
  const result = await p.end(id);
  assert.equal(closed, false);
  assert.equal(result.output, '');
  assert.equal(result.signal, 'SIGKILL');
});

test('Bash backpressure refuses new input without retracting interrupted writes', async t => {
  const p = await setup(t);
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const id = await p.start('until test -e go; do sleep .01; done; cat', { stdin: true });
  const controller = new AbortController();
  const data = 'x'.repeat(1 << 20);
  const pending = p.send(id, data, controller.signal);
  controller.abort();
  await assert.rejects(pending, /input may still be delivered/i);
  const pipe = spawn.mock.calls[0].this.stdin;
  assert.equal(pipe.writableNeedDrain, true);
  const queued = pipe.writableLength;
  const attempts = Promise.allSettled(['first', 'second', 'third'].map(s => p.send(id, s)));
  assert.equal(pipe.writableLength, queued);
  const drained = once(pipe, 'drain');
  await writeFile(join(p.cwd, 'go'), '');
  await drained;
  for (const result of await attempts) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /input is full.*not submitted/i);
  }
  await Promise.all([p.send(id, 'end'), p.send(id, null)]);
  assert.equal(await readFile((await p.end(id)).outputFile, 'utf8'), data + 'end');
});

test('a broken input pipe can mean that the first command already ran', async t => {
  const p = await setup(t);
  const id = await p.start('bash -s', { stdin: true });
  const batch = 'echo first\nexit\n#' + 'x'.repeat(2 << 20);
  await assert.rejects(p.send(id, batch), /(?:EPIPE|ECONNRESET).*input may already have reached the job/i);
  assert.equal((await p.end(id)).output, 'first\n');
});

test('closing stdin early and killing a blocked writer do not hang or abort the host', async t => {
  const p = await setup(t);
  const early = await p.start('exec 0<&-; printf closed; exec sleep 20', { stdin: true });
  await until(() => p.read(early), r => r.output === 'closed');
  await assert.rejects(p.send(early, 'input'), /accept|EPIPE|closed/);
  const slow = await p.start('exec sleep 20', { stdin: true });
  const write = assert.rejects(p.send(slow, 'x'.repeat(8 << 20)));
  const next = assert.rejects(p.send(slow, 'more'), /not submitted/);
  await p.send(slow, null);
  await p.cancel(slow);
  await Promise.all([write, next]);
  assert.equal((await p.end(slow)).reason, 'cancelled');
});

test('synchronous spawn failures close the log and leave usable records', async t=>{
  const p=await setup(t);
  const failed=await p.end(await p.start('echo \0'));
  assert.equal(failed.reason,'start_error');
  assert.match(failed.error, /null bytes/i);
  assert.equal(failed.startedAt,undefined);
  assert.equal((await stat(failed.outputFile)).size,0);
});

test('process substitutions finish writing after Bash exits, including nonzero exits', async t => {
  const p = await setup(t);
  const r = await p.end(await p.start('exec > >(tee log) 2>&1; echo one; echo two; echo LAST; exit 7'));
  assert.equal(r.exitCode, 7);
  assert.equal(r.output, 'one\ntwo\nLAST\n');
  assert.equal(await readFile(join(p.cwd, 'log'), 'utf8'), r.output);
  assert.equal(r.outputIncomplete, false);
});

test('late writes refresh the quiet period but not the absolute bound', async t => {
  const p = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node 24's mock Timeout.refresh() is a no-op. Reschedule on the same clock.
  const schedule = setTimeout, cancel = clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args) => ({
    timer: schedule(...args), unref() { return this; },
    refresh() { cancel(this.timer); this.timer = schedule(...args); },
  }));
  t.mock.method(globalThis, 'clearTimeout', handle => cancel(handle?.timer));

  for (const end of ['eof', 'bound']) {
    // Release each write only after the previous one reached the log.
    const id = await p.start(`(for i in {1..5}; do until test -f ${end}-$i; do sleep .01; done; printf x; done
      ${end === 'bound' ? 'sleep 30' : ''}) &`);
    await until(() => p.read(id), r => r.state === 'draining');
    for (let i = 1; i <= 5; i++) {
      t.mock.timers.tick(90);
      await writeFile(join(p.cwd, end + '-' + i), '');
      const r = await until(() => p.read(id), r => r.bytes === i || r.state === 'finished');
      assert.equal(r.output, 'x'.repeat(i));
    }
    if (end === 'bound') {
      t.mock.timers.tick(49);
      assert.equal((await p.read(id)).outputIncomplete, false);
      t.mock.timers.tick(1);
      assert.equal((await p.read(id)).outputIncomplete, true);
    }
    const r = await p.end(id);
    assert.equal(r.state, 'finished');
    assert.equal(r.output, 'xxxxx');
    assert.equal(r.outputIncomplete, end === 'bound');
  }
});

test('an open pipe is cut off after the quiet period', async t => {
  const p = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = await p.start('sleep 30 &');
  await until(() => p.read(id), r => r.state === 'draining');
  t.mock.timers.tick(99);
  assert.equal((await p.read(id)).outputIncomplete, false);
  t.mock.timers.tick(1);
  assert.equal((await p.read(id)).outputIncomplete, true);
  assert.equal((await p.end(id)).state, 'finished');
});

test('the log keeps stdout and stderr in write order for inline and sourced commands', async t => {
  const p = await setup(t);
  for (const prefix of ['', '#'.repeat(70000) + '\n']) {
    const r = await p.end(await p.start(prefix + 'for i in {1..100}; do printf A; printf B >&2; done'));
    assert.equal(await readFile(r.outputFile, 'utf8'), 'AB'.repeat(100));
  }
});

test('a deadline during draining stops the writer and reports timeout in the notice and result', async t => {
  const p = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = await p.start('read; (printf x; sleep 30; touch beyond; printf BEYOND) &',
    { stdin: true, notify: true, timeoutSeconds: 1 });
  // Hold Bash until the deadline falls inside the 100 ms quiet window.
  t.mock.timers.tick(950);
  await p.send(id, null);
  await until(() => p.read(id), r => r.state === 'draining' && r.output === 'x');
  const notice = p.call('wait', { messageFrom: id, timeout_ms: 5000 });
  t.mock.timers.tick(50);
  assert.equal((await p.read(id)).outputIncomplete, true);
  const { message } = await notice;
  for (const r of [message.completion, await p.end(id)]) {
    assert.equal(r.reason, 'timeout');
    assert.equal(r.exitCode, null);
    assert.equal(r.outputIncomplete, true);
    assert.equal(r.output, 'x');
  }
  await assert.rejects(stat(join(p.cwd, 'beyond')), { code: 'ENOENT' });
});

test('an explicit stop during draining reports cancellation without a notice', async t => {
  const p = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = await p.start('sleep 30 &', { notify: true });
  await until(() => p.read(id), r => r.state === 'draining');
  await p.cancel(id);
  const r = await p.end(id);
  assert.equal(r.reason, 'cancelled');
  assert.equal(r.exitCode, null);
  assert.equal(r.outputIncomplete, true);
  assert.equal(r.notice, 'off');
});
