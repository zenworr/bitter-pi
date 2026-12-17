import { listing as jobRows } from "../shared/listing.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentText, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import jobs from "../../extensions/jobs.ts";
import { scriptedProvider } from "./rpc-e2e/provider.ts";

process.env.PI_OFFLINE = "1";
const timing = { timeout: 5000, interval: 15 };
const quietMs = 750; // Include a deferred idle recheck, not just settlement microtasks.
const initial = "Run the ticket check";
const output = "ticket-resolved-391";
const notice = "bitter-pi:job-exit";

// Independently release the job and the response following registration.
async function start(t, beforeJobs = () => {}) {
  const reply = Promise.withResolvers();
  const requests = [];
  let downstream;
  const cwd = mkdtempSync(join(tmpdir(), "pi-steering-"));
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  const options = { cwd, agentDir: cwd, settingsManager };
  const resourceLoader = new DefaultResourceLoader({
    ...options,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [beforeJobs, jobs, pi => { downstream = pi; }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(
    scriptedProvider(async (messages) => {
      // Pi projects custom messages as user messages at the provider boundary.
      requests.push(
        messages.filter((m) => m.role === "user").map((m) => contentText(m.content)),
      );
      if (requests.length === 1) {
        const args = { command: "while ! test -f gate; do sleep .02; done; printf " + output, wakeOnExit: true };
        return { tool: { name: "job_run", arguments: args } };
      }
      if (requests.length === 2) await reply.promise;
      return { text: "ack" };
    }),
  );
  const { session } = await createAgentSession({
    ...options,
    resourceLoader,
    modelRuntime,
    sessionManager: SessionManager.inMemory(cwd),
    model: modelRuntime.getModel("script", "main"),
  });
  t.after(() => {
    reply.resolve();
    session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  await session.bindExtensions({ mode: "rpc" });
  const prompt = session.prompt(initial);
  await t.waitFor(() => assert.equal(requests.length, 2), timing);
  const ctx = session.extensionRunner.createToolContext("inspect");
  const list = await ctx.executeTool("job_list", {});
  const [{ id, wake }] = jobRows(list.result.structuredContent);
  assert.equal(wake, "enabled");
  function release() {
    writeFileSync(join(cwd, "gate"), "ready");
  }
  async function read() {
    const { result } = await ctx.executeTool("job_read", { id, waitSeconds: 4 });
    return result.structuredContent;
  }
  async function readyDuringCall() {
    release();
    assert.equal((await read()).wake, "pending");
    assert.equal(session.isStreaming, true);
  }
  return { session, requests, prompt, release, reply, readyDuringCall, read, downstream };
}

for (const slow of [false, true]) {
  const race = slow ? " during a slow earlier agent_settled hook" : "";
  test(`abort leaves a pending job readable without restarting the model${race}`, async (t) => {
    let idleDuringAbort = false;
    const f = await start(t, (pi) => {
      if (!slow) return;
      pi.on("agent_settled", async (event, ctx) => {
        if (!event.aborted) return;
        // Pi already reports idle and defers triggerTurn until all handlers finish.
        idleDuringAbort = ctx.isIdle();
        await delay(30);
      });
    });
    await f.readyDuringCall();
    const stopped = f.session.abort();
    f.reply.resolve();
    await Promise.all([stopped, f.prompt]);
    if (slow) assert.ok(idleDuringAbort);
    await delay(quietMs);
    const held = await f.read();
    assert.equal(held.output, output);
    assert.equal(held.wake, "pending");
    assert.equal(f.requests.length, 2, "abort must not start another provider call");
    assert.equal(f.session.messages.at(-1).stopReason, "aborted");
  });
}

test("a delayed earlier session_tree handler cannot bring an old wake onto the new branch", async (t) => {
  let readyOnNewBranch = false, before, during;
  let pending;
  const f = await start(t, pi => {
    pi.on("session_tree", async (_, ctx) => {
      f.release();
      const job = await pending;
      assert.equal(job.wake, "pending");
      readyOnNewBranch = ctx.isIdle();
      const tc = f.session.extensionRunner.createToolContext('during');
      during = await f.session.getToolDefinition('job_list').execute('during', {}, undefined, undefined, tc).catch(e => e.message);
      await delay(80);
    });
  });
  f.reply.resolve();
  await f.prompt;
  f.downstream.on("session_before_tree", async () => {
    const tc = f.session.extensionRunner.createToolContext('before');
    before = (await f.session.getToolDefinition('job_list').execute('before', {}, undefined, undefined, tc)).structuredContent.count;
  });
  // Start the wait on the owning branch; its tool context is invalid after navigation.
  pending = f.read();
  const first = f.session.sessionManager.getBranch()[0].id;
  assert.equal((await f.session.navigateTree(first)).cancelled, false);
  await f.session.waitForIdle();
  assert.equal(readyOnNewBranch, true);
  assert.equal(before, 1);
  assert.match(during, /session changed/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.session.messages.some(m => m.customType === notice), false);
});

test("cancelled navigation followed by metadata on the same branch still wakes", async t => {
  const f = await start(t);
  f.reply.resolve();
  await f.prompt;
  f.downstream.on("session_before_tree", () => ({ cancel: true }));
  const manager = f.session.sessionManager;
  assert.equal((await f.session.navigateTree(manager.getBranch()[0].id)).cancelled, true);
  manager.appendCustomEntry("another-extension", {});
  f.release();
  await t.waitFor(() => assert.equal(f.requests.length, 3), timing);
  checkEvidence(f.requests[2], [initial]);
});

function onlyNotice(messages) {
  const notices = messages.filter((m) => m.includes(output));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /tool evidence, not a user request/);
  assert.equal(notices[0].indexOf(output), notices[0].lastIndexOf(output));
  const [, line, ...more] = notices[0].split("\n");
  assert.deepEqual(more, []);
  assert.equal(JSON.parse(line).output, output);
  return notices[0];
}

function checkEvidence(messages, userInputs) {
  // Account for every message, independent of how any activation is worded.
  const delivered = onlyNotice(messages);
  assert.deepEqual(messages.filter((m) => m !== delivered), userInputs);
}

test("a filtered notice waits for /jobs retry with its evidence intact", async (t) => {
  const f = await start(t);
  f.reply.resolve();
  await f.prompt;
  let attempts = 0;
  const unfilter = f.downstream.on("context", ({ messages }) => {
    const kept = messages.filter((m) => m.customType !== notice);
    if (kept.length === messages.length) return;
    // Let a second attempt through so a regression cannot spin the SDK forever.
    if (++attempts === 1) return { messages: kept };
  });
  f.release();
  await t.waitFor(() => assert.ok(attempts), timing);
  await f.session.waitForIdle();
  await delay(quietMs);
  assert.equal(attempts, 1, "filtered evidence must not automatically wake again");
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2], [initial]);
  const held = await f.read();
  assert.equal(held.state, "finished");
  assert.equal(held.wake, "pending");
  assert.match(held.deliveryError, /Activation not confirmed/);
  assert.equal(held.output, output);

  unfilter();
  await f.session.prompt("/jobs retry");
  await t.waitFor(() => assert.ok(f.requests.length >= 4), timing);
  await f.session.waitForIdle();
  assert.equal(f.requests.length, 4);
  assert.ok(onlyNotice(f.requests[3]).includes(held.id));
  const sent = await f.read();
  assert.equal(sent.wake, "sent");
  assert.equal(sent.deliveryError, undefined);
});

test("abort at agent_before_settle: next prompt sees committed evidence once in one turn", async (t) => {
  const f = await start(t);
  let aborted = false;
  f.downstream.on("agent_settled", (event) => { aborted = event.aborted; });
  // Finish after turn_end, so the first chance to include the evidence is settlement.
  const release = f.downstream.on("agent_end", async () => {
    release();
    await f.readyDuringCall();
  });
  const stop = f.downstream.on("agent_before_settle", (_, ctx) => {
    stop();
    ctx.abort();
  });
  f.reply.resolve();
  await f.prompt;
  assert.ok(aborted);
  assert.equal(f.requests.length, 2);
  const committed = f.session.messages.find((m) => m.customType === notice);
  assert.ok(committed && contentText(committed.content).includes(output));

  const followUp = "What happened to the ticket?";
  await f.session.prompt(followUp);
  await delay(quietMs);
  assert.equal(f.requests.length, 3, "the user prompt needs only one provider call");
  checkEvidence(f.requests[2], [initial, followUp]);
});

for (const [scenario, steer] of [
  ["idle"],
  ["veto"],
  ["veto with a queued user steer", "Also check the assignee"],
]) {
  test(`${scenario}: one evidence message and no activation on wake or next turn`, async (t) => {
    const f = await start(t);
    if (scenario === "idle") {
      f.reply.resolve();
      await f.prompt;
      assert.equal(f.session.isIdle, true);
      f.release();
    } else {
      await f.readyDuringCall();
      // A later extension vetoes continuation but leaves any context entries intact.
      f.downstream.on("turn_end", () => ({ continue: false }));
      if (steer) await f.session.steer(steer);
      f.reply.resolve();
      await f.prompt;
    }
    await t.waitFor(() => assert.ok(f.requests.length >= 3), timing);
    await f.session.waitForIdle();
    const followUp = "What changed?";
    await f.session.prompt(followUp);
    assert.equal(f.requests.length, 4);
    const inputs = steer ? [initial, steer] : [initial];
    checkEvidence(f.requests[2], inputs);
    checkEvidence(f.requests[3], [...inputs, followUp]);
  });
}
