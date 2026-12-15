import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
import { Type } from "typebox";
import jobs from "../../extensions/jobs.ts";
import { CHANGED } from "../../src/jobs/status.cjs";
import { scriptedProvider } from "./rpc-e2e/provider.ts";

process.env.PI_OFFLINE = "1";
const timing = { timeout: 5000, interval: 15 };
const quietMs = 750; // Include a deferred idle recheck, not just settlement microtasks.
const initial = "Watch the ticket";
const evidence = "ticket-resolved-391";
const notice = "pi-background:notice:v1";

// Independently release the watched tool and the response following registration.
async function watch(t, beforeJobs = () => {}) {
  const sample = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const requests = [];
  let downstream;
  function ticket(pi) {
    downstream = pi;
    pi.events.on(CHANGED, ({ items }) => {
      const item = items.find((item) => item.state === "ready");
      if (item) ready.resolve(item.id);
    });
    pi.registerTool({
      name: "ticket",
      label: "Ticket",
      description: "Read ticket status",
      parameters: Type.Object({}),
      async execute() {
        await sample.promise;
        return { content: [{ type: "text", text: evidence }], details: {} };
      },
    });
  }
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
    extensionFactories: [beforeJobs, jobs, ticket],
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
        const args = { tool: "ticket", args: {}, filter: "." };
        return { tool: { name: "background_watch", arguments: args } };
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
    sample.resolve();
    reply.resolve();
    session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  await session.bindExtensions({ mode: "rpc" });
  const prompt = session.prompt(initial);
  await t.waitFor(() => assert.equal(requests.length, 2), timing);
  async function readyDuringCall() {
    sample.resolve();
    // Resume in the readiness microtask, before an idle wake timer can fire.
    await ready.promise;
    assert.equal(session.isStreaming, true);
  }
  async function read() {
    const ctx = session.extensionRunner.createToolContext("inspect");
    const { result } = await ctx.executeTool("background_read", { id: await ready.promise });
    return result.structuredContent;
  }
  return { session, requests, prompt, sample, reply, ready: ready.promise, readyDuringCall, read, downstream };
}

for (const slow of [false, true]) {
  const race = slow ? " during a slow earlier agent_settled hook" : "";
  test(`abort leaves a ready watch readable without restarting the model${race}`, async (t) => {
    let idleDuringAbort = false;
    const f = await watch(t, (pi) => {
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
    assert.equal(JSON.parse((await f.read()).evidence), evidence);
    assert.equal(f.requests.length, 2, "abort must not start another provider call");
    assert.equal(f.session.messages.at(-1).stopReason, "aborted");
  });
}

test("a delayed earlier session_tree handler cannot bring an old wake onto the new branch", async (t) => {
  let readyOnNewBranch = false;
  const f = await watch(t, pi => {
    pi.on("session_tree", async (_, ctx) => {
      f.sample.resolve();
      await f.ready;
      readyOnNewBranch = ctx.isIdle();
      await delay(80);
    });
  });
  f.reply.resolve();
  await f.prompt;
  const first = f.session.sessionManager.getBranch()[0].id;
  assert.equal((await f.session.navigateTree(first)).cancelled, false);
  await f.session.waitForIdle();
  assert.equal(readyOnNewBranch, true);
  assert.equal(f.requests.length, 2);
  assert.equal(f.session.messages.some(m => m.customType === notice), false);
});

test("cancelled navigation followed by metadata on the same branch still wakes", async t => {
  const f = await watch(t);
  f.reply.resolve();
  await f.prompt;
  f.downstream.on("session_before_tree", () => ({ cancel: true }));
  const manager = f.session.sessionManager;
  assert.equal((await f.session.navigateTree(manager.getBranch()[0].id)).cancelled, true);
  manager.appendCustomEntry("another-extension", {});
  f.sample.resolve();
  await t.waitFor(() => assert.equal(f.requests.length, 3), timing);
  checkEvidence(f.requests[2], [initial]);
});

function onlyNotice(messages) {
  const notices = messages.filter((m) => m.includes(evidence));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /tool evidence, not a user request/);
  assert.equal(notices[0].indexOf(evidence), notices[0].lastIndexOf(evidence));
  return notices[0];
}

function checkEvidence(messages, userInputs) {
  // Account for every message, independent of how any activation is worded.
  const delivered = onlyNotice(messages);
  assert.deepEqual(messages.filter((m) => m !== delivered), userInputs);
}

test("a filtered notice waits for /background retry with its evidence intact", async (t) => {
  const f = await watch(t);
  f.reply.resolve();
  await f.prompt;
  let attempts = 0;
  const unfilter = f.downstream.on("context", ({ messages }) => {
    const kept = messages.filter((m) => m.customType !== notice);
    if (kept.length === messages.length) return;
    // Let a second attempt through so a regression cannot spin the SDK forever.
    if (++attempts === 1) return { messages: kept };
  });
  f.sample.resolve();
  await t.waitFor(() => assert.ok(attempts), timing);
  await f.session.waitForIdle();
  await delay(quietMs);
  assert.equal(attempts, 1, "filtered evidence must not automatically wake again");
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2], [initial]);
  const held = await f.read();
  assert.equal(held.state, "ready");
  assert.equal(JSON.parse(held.evidence), evidence);

  unfilter();
  await f.session.prompt("/background retry");
  await t.waitFor(() => assert.ok(f.requests.length >= 4), timing);
  await f.session.waitForIdle();
  assert.equal(f.requests.length, 4);
  assert.ok(onlyNotice(f.requests[3]).includes(held.id));
  assert.equal((await f.read()).state, "submitted");
});

test("abort at agent_before_settle: next prompt sees committed evidence once in one turn", async (t) => {
  const f = await watch(t);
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
  assert.ok(committed && contentText(committed.content).includes(evidence));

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
    const f = await watch(t);
    if (scenario === "idle") {
      f.reply.resolve();
      await f.prompt;
      assert.equal(f.session.isIdle, true);
      f.sample.resolve();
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
