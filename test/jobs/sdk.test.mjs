import { listing as jobRows } from "../shared/listing.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { contentText, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import extension from "../../extensions/jobs.ts";
import { scriptedProvider } from "./rpc-e2e/provider.ts";

process.env.PI_OFFLINE = "1";
// Real Pi routing and Code Mode with a scripted provider; no credentials required.
for (const mode of [
  "busy-pair",
  "reject-draft",
  "idle-job",
  "cancel-tree",
  "cancel-tree-no-idle-binding",
  "cleanup",
  "stale-token",
  "dispose-pending",
  "dispose-ready",
])
  test(mode, async (t) => {
    const veto = mode.startsWith("cancel-tree");
    const unbound = mode === "cancel-tree-no-idle-binding";
    const cwd = mkdtempSync(join(tmpdir(), "jobs-sdk-")),
      agentDir = join(cwd, "agent");
    mkdirSync(agentDir);
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const settingsManager = SettingsManager.inMemory({
      defaultTools: ["+codemode"],
      cacheWarming: "off",
    });
    let first = false, gatePi, rejected = 0;
    const observed = [];
    const replyGate = Promise.withResolvers();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        createCodemodeExtension({ mode: "only", models: false }),
        extension,
        (pi) => {
          gatePi = pi;
        },
      ],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    let calls = 0;
    async function reply(messages) {
      const n = ++calls;
      observed.push(JSON.stringify(messages));
      if (mode === "cleanup") {
        if (n === 1) return { code: `for(const label of ['temporary','intentional']) await tools.job_run({command:'sleep 60',label});return 'ready'` };
        if (n === 3) return { code: `const {path}=await tools.processes({});
          const items=(await tools.read({path})).trim().split('\\n').map(JSON.parse);
          const target=items.find(x=>x.name==='temporary');const r=await tools.stop({id:target.id});return {cancelled:r.id===target.id,kept:items.find(x=>x.name==='intentional').name}` };
      } else if (n === 1) {
        if (veto || mode === "idle-job" || mode === "stale-token")
          return { code: `return await tools.job_run({command:"while ! test -f gate; do sleep .02; done; printf fixture-job-value; exit 23",notify:true})` };
        return { code: `const ids=[]; for (const v of ['blue','green']) {
          const {id} = await tools.job_run({command:'while ! test -f gate; do sleep .02; done; printf ' + v + '-evidence',notify:true});
          ids.push(id);
        } return ids` };
      }
      if (n === 2 && ["busy-pair", "reject-draft", "dispose-ready"].includes(mode)) await replyGate.promise;
      return { text: "ack" };
    }
    modelRuntime.registerNativeProvider(scriptedProvider(reply));
    const manager = SessionManager.inMemory(cwd);
    const model = modelRuntime.getModel("script", "main");
    assert.ok(model);
    const { session } = await createAgentSession({
      modelRuntime,
      model,
      cwd,
      agentDir,
      resourceLoader,
      settingsManager,
      sessionManager: manager,
    });
    session.subscribe((e) => {
      if (e.type === "agent_settled") first = true;
    });
    let idleWaits = 0;
    await session.bindExtensions({
      mode: "rpc",
      commandContextActions: unbound ? undefined : {
        waitForIdle() { idleWaits++; return session.waitForIdle(); },
      },
    });
    const prompt = session.prompt("fixture");
    async function until(f) {
      const end = Date.now() + 5000;
      while (!(await f())) {
        assert.ok(Date.now() < end, JSON.stringify(observed).slice(-1800));
        await delay(15);
      }
    }
    async function readJobs() {
      const ctx = session.extensionRunner.createToolContext("inspect");
      const { result } = await ctx.executeTool("processes", {});
      return jobRows(result.structuredContent).filter(r=>r.kind!=='session');
    }
    try {
      if (mode === "cleanup") {
        await prompt;
        assert.equal(calls, 2); // No housekeeping inference.
        await session.prompt("Cancel the temporary job");
        assert.equal(calls, 4);
        assert.doesNotMatch(observed[2], /Still running/);
        assert.match(observed[3], /cancelled.{0,8}:true/);
        assert.match(observed[3], /kept.{0,8}:.{0,8}intentional/);
        return;
      }
      if (veto || mode === "idle-job" || mode === "stale-token") {
        await prompt;
        assert.equal(calls, 2);
        assert.equal(first, true);
        if (mode === "stale-token")
          await session.navigateTree(manager.getBranch()[0].id);
        if (veto) {
          let ready = false;
          gatePi.on("session_before_tree", async () => {
            writeFileSync(join(cwd, "gate"), "ok");
            await until(async () => (await readJobs())[0]?.notice === "pending");
            ready = true;
            // An extension can take time to decide whether to let the user leave.
            await delay(450);
            return { cancel: true };
          });
          const result = await session.navigateTree(manager.getBranch()[0].id, {
            summarize: true,
          });
          assert.equal(result.cancelled, true);
          assert.equal(ready, true);
          assert.equal(calls, 2);
          assert.equal(idleWaits, unbound ? 0 : 1);
          if (unbound) {
            assert.equal((await readJobs())[0].notice, "pending");
            await session.prompt("Continue.");
          }
        } else writeFileSync(join(cwd, "gate"), "ok");
        if (mode === "stale-token") {
          await delay(200);
          assert.equal(calls, 2);
          return;
        }
        await until(() => calls >= 3);
        await delay(200);
        assert.equal(calls, 3);
        assert.doesNotMatch(observed[2], /bitter-process-idle/);
        const last = JSON.parse(observed[2]).filter((m) =>
          m.role === "user" && JSON.stringify(m).includes("fixture-job-value"),
        );
        assert.equal(last.length, 1);
        assert.match(JSON.stringify(last), /completion/);
        assert.doesNotMatch(observed[2], /Background (wake|activation)\./);
        assert.match(JSON.stringify(last), /fixture-job-value/);
        assert.match(JSON.stringify(last), /23/);
        return;
      }
      await until(() => calls >= 2);
      let jobs = await readJobs();
      assert.equal(jobs.length, 2);
      assert.ok(jobs.every(j => j.notice === "enabled"));
      await until(() => jobs.every(j => existsSync(j.outputFile)));
      if (mode === "dispose-pending") {
        await prompt;
        session.dispose();
        writeFileSync(join(cwd, "gate"), "ok");
        await until(() => jobs.every(j => !existsSync(j.outputFile)));
        await delay(350);
        assert.equal(calls, 2);
        return;
      }
      writeFileSync(join(cwd, "gate"), "ok");
      await until(async () => {
        jobs = await readJobs();
        return jobs.length === 2 && jobs.every(j => j.notice === "pending");
      });
      await delay(350);
      assert.equal(calls, 2);
      assert.equal(first, false);
      if (mode === "dispose-ready") {
        session.dispose();
        replyGate.resolve();
        await prompt.catch(() => {});
        await until(() => jobs.every(j => !existsSync(j.outputFile)));
        await delay(400);
        assert.equal(calls, 2);
        return;
      }
      if (mode === 'reject-draft') {
        gatePi.on('message_end', e => {
          if (e.message.customType !== 'bitter-pi:mail' || rejected++) return;
          return { message: { ...e.message, content: 'filtered by the test extension' } };
        });
      }
      replyGate.resolve();
      await prompt;
      await until(() => calls >= 3);
      await delay(350);
      assert.equal(calls, 3);
      for (const j of jobs) assert.ok(observed[1].includes(j.id));
      if (mode === 'reject-draft') {
        assert.equal(rejected, 1);
        assert.deepEqual((await readJobs()).map(j => j.notice), ['pending','pending']);
        await session.prompt('continue');
        assert.equal(calls, 4);
      }
      // Only count the projected custom message, not unrelated tool history.
      const notices = JSON.parse(observed.at(-1)).filter(m => m.role === "user")
        .map(m => contentText(m.content)).filter(text => text.startsWith('{"from":"job_'));
      assert.equal(notices.length, 1);
      const rows = notices[0].split("\n").map(line => JSON.parse(line).completion);
      assert.deepEqual(rows.map(row => row.output).sort(), ["blue-evidence", "green-evidence"]);
      assert.deepEqual(rows.map(row => row.id).sort(), jobs.map(j => j.id).sort());
      assert.deepEqual((await readJobs()).map(j => j.notice), ["sent", "sent"]);
    } finally {
      replyGate.resolve();
      if (mode === "cleanup")
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
      session.dispose();
    }
  });
