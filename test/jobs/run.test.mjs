import assert from "node:assert/strict";
import { ChildProcess, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { run } from "../../src/jobs/run.ts";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const runner = import.meta.resolve("../../src/jobs/run.ts");

function start(command, cwd = process.cwd(), onChange = () => {}, input = false, launch = run) {
  const job = { state: "starting", bytes: 0, tail: Buffer.alloc(0) };
  const { promise: done, resolve } = Promise.withResolvers();
  launch(job, command, cwd, undefined, () => onChange(job), resolve, {
    write: () => true, async close() {},
  }, input);
  return { job, done };
}

test("failed spawn has no exit code or exit listener", async () => {
  const before = process.listeners("exit");
  const { job, done } = start("true", runner + ".missing");
  await done;
  assert.equal(job.reason, "start_error");
  assert.match(job.error, /ENOENT/);
  assert.ok(job.error.includes(runner + ".missing"));
  assert.equal(job.exitCode, null);
  const invalid = {};
  assert.throws(() => run(invalid, "\0", process.cwd()), { code: "ERR_INVALID_ARG_VALUE" });
  assert.equal(invalid.exitCode, null);
  assert.deepEqual(process.listeners("exit"), before);
});

test("the exit hook protects the group through draining; cancellation still kills immediately", async () => {
  const before = process.listeners("exit");
  let draining, stopped;
  const { done } = start("sleep 10 &", process.cwd(), job => {
    if (job.state === "draining") {
      draining = process.listenerCount("exit");
      job.stop("cancelled");
      stopped = process.listeners("exit");
    }
  });
  assert.equal(process.listenerCount("exit"), before.length + 1);
  await done;
  assert.equal(draining, before.length + 1);
  assert.deepEqual(stopped, before);
});

test("overlapping sessions share one exit hook across reloads and forget finished jobs", async (t) => {
  const before = process.listeners("exit");
  const first = start("exit 7");
  const reloaded = await import(runner + "?reload");
  const second = start("exec sleep 10", undefined, undefined, false, reloaded.run);
  t.after(() => {
    second.job.stop?.("cancelled");
    return second.done;
  });
  const hooks = process.listeners("exit").filter(fn => !before.includes(fn));
  assert.equal(hooks.length, 1);
  await first.done;
  assert.equal(first.job.exitCode, 7);
  assert.ok(process.listeners("exit").includes(hooks[0]));

  const kill = t.mock.method(process, "kill");
  try {
    hooks[0]();
    assert.deepEqual(kill.mock.calls.map(c => c.arguments[1]),
      process.platform === "darwin" ? ["SIGSTOP", "SIGKILL", "SIGKILL"] : ["SIGKILL"]);
  } finally {
    kill.mock.restore();
  }
  second.job.stop("cancelled");
  await second.done;
  assert.deepEqual(process.listeners("exit"), before);
});

test("Darwin ignores only missing groups and redundant zombie EPERM", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { value: "darwin" });
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  const before = process.listeners("exit");
  for (const [pass, code, error, hostExit] of [
    [1, "ESRCH", false, true], [1, "EPERM", true, false], [1, "EINVAL", true, true],
    [2, "ESRCH", false, false], [2, "EPERM", false, true], [2, "EINVAL", true, true],
    [2, undefined, false, true],
  ]) {
    // Cancel synchronously, but let Bash exit on its own with signals mocked.
    const { job, done } = start("true", process.cwd(), undefined, true);
    const child = spawn.mock.calls.at(-1).this;
    const signals = [];
    const kill = t.mock.method(process, "kill", (pid, signal) => {
      signals.push([pid, signal, child.stdin.destroyed]);
      if (code && signals.length === pass + 1) throw Object.assign(Error(code), { code });
      return true;
    });
    job.stop("cancelled");
    assert.ok(child.stdin.destroyed);
    const expected = ["SIGSTOP", ...Array(pass).fill("SIGKILL")].map(signal => [-child.pid, signal, false]);
    assert.deepEqual(signals, expected);
    if (pass === 1 && error) {
      for (const signal of ["SIGSTOP", "SIGKILL", "SIGKILL"]) expected.push([-child.pid, signal, true]);
    }
    if (hostExit) {
      process.listeners("exit").find(fn => !before.includes(fn))();
      assert.deepEqual(signals, expected);
    }
    await done;
    kill.mock.restore();
    assert.deepEqual(signals, expected);
    assert.equal(job.reason, error ? "cleanup_error" : "cancelled");
    if (error) assert.ok(job.error.endsWith(code));
  }
});

async function stopped(pid) {
  try {
    if (process.platform !== "linux") {
      process.kill(pid, 0);
      return false;
    }
    // An orphan can remain a zombie until the host's init reaps it.
    return (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1][0] === "Z";
  } catch (e) {
    if (e.code === "ESRCH" || e.code === "ENOENT") return true;
    throw e;
  }
}

test("clean host exit stops both the detached shell and its descendant", () => checkExit(false));
test("clean host exit stops both processes after a partial Darwin group kill", () => checkExit(true));

async function checkExit(partial) {
  const host = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { run } from './run.ts';
    import { writeSync } from 'node:fs';
    if (${partial}) {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const kill = process.kill;
      process.kill = (pid, signal) => {
        // A failing synthetic case must still let sleep expire on its own.
        if (pid < 0 && signal === 'SIGSTOP') return true;
        if (pid < 0 && signal === 'SIGKILL') {
          process.kill = kill;
          return kill(-pid, signal); // Only the detached leader receives the first KILL.
        }
        return kill(pid, signal);
      };
    }
    const job = { bytes: 0, tail: Buffer.alloc(0) };
    writeSync(1, Date.now() + ' ');
    run(job, 'sleep 10 & echo $$ $!; wait', process.cwd(), undefined,
      () => {}, () => process.exit(1), {
        write(chunk) {
          writeSync(1, chunk);
          if (chunk.includes(10)) process.exit(0);
          return true;
        },
        async close() {},
      });
  `], { cwd: new URL("../../src/jobs/", import.meta.url), encoding: "utf8", timeout: 20000 });
  assert.ifError(host.error);
  assert.equal(host.status, 0, host.signal || host.stderr);
  assert.match(host.stdout, /^\d+ \d+ \d+\n$/);
  const [started, ...pids] = host.stdout.trim().split(" ").map(Number);
  // Exclude Pi imports, but never let sleep expire and mask a missed kill.
  assert.ok(Date.now() - started < 5000, "job host took over 5s to exit");
  for (const pid of pids) {
    for (let i = 0; i < 100 && !(await stopped(pid)); i++) await delay(10);
    if (!(await stopped(pid))) {
      let detail = "";
      if (process.platform === "darwin") {
        const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "pid=", "-o", "pgid=", "-o", "stat="],
          { encoding: "utf8", timeout: 1000 });
        const row = ps.stdout?.trim().match(/^(\d+)\s+(\d+)\s+([A-Za-z0-9+<>_-]+)$/);
        if (row) detail = ` (pid=${row[1]} pgid=${row[2]} stat=${row[3]})`;
      }
      assert.fail(`job process ${pid} survived host exit${detail}`);
    }
  }
}
