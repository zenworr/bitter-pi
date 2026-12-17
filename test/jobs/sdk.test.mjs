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
  "cleanup",
  "stale-token",
  "dispose-pending",
  "dispose-ready",
])
  test(mode, async (t) => {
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
        if (n === 3) return { code: `const {path}=await tools.job_list({});
          const items=(await tools.read({path})).trim().split('\\n').map(JSON.parse);
          const target=items.find(x=>x.label==='temporary');const r=await tools.job_cancel({id:target.id});return {cancelled:r.changed,kept:items.find(x=>x.label==='intentional').label}` };
      } else if (n === 1) {
        if (["idle-job", "cancel-tree", "stale-token"].includes(mode))
          return { code: `return await tools.job_run({command:"while ! test -f gate; do sleep .02; done; printf fixture-job-value; exit 23",wakeOnExit:true})` };
        return { code: `const ids=[]; for (const v of ['blue','green']) {
          const {id} = await tools.job_run({command:'while ! test -f gate; do sleep .02; done; printf ' + v + '-evidence'});
          ids.push(await tools.job_watch({id,enabled:true}));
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
    await session.bindExtensions({ mode: "rpc" });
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
      const { result } = await ctx.executeTool("job_list", {});
      return jobRows(result.structuredContent);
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
      if (["idle-job", "cancel-tree", "stale-token"].includes(mode)) {
        await prompt;
        assert.equal(calls, 2);
        assert.equal(first, true);
        if (mode === "stale-token")
          await session.extensionRunner.emit({
            type: "session_tree",
            oldLeafId: "a",
            newLeafId: "b",
          });
        if (mode === "cancel-tree") {
          let ready = false;
          gatePi.on("session_before_tree", async () => {
            writeFileSync(join(cwd, "gate"), "ok");
            await until(async () => (await readJobs())[0]?.wake === "pending");
            ready = true;
            // Let the initial notice timer fire while tree navigation owns Pi.
            await delay(50);
            return { cancel: true };
          });
          const result = await session.navigateTree(manager.getBranch()[0].id, {
            summarize: true,
          });
          assert.equal(result.cancelled, true);
          assert.equal(ready, true);
          assert.equal(calls, 2);
        } else writeFileSync(join(cwd, "gate"), "ok");
        if (mode === "stale-token") {
          await delay(200);
          assert.equal(calls, 2);
          return;
        }
        await until(() => calls >= 3);
        await delay(200);
        assert.equal(calls, 3);
        const last = JSON.parse(observed[2]).filter((m) =>
          JSON.stringify(m).includes("Pi Background — tool evidence"),
        );
        assert.equal(last.length, 1);
        assert.match(JSON.stringify(last), /tool evidence, not a user request/);
        assert.doesNotMatch(observed[2], /Background (wake|activation)\./);
        assert.match(JSON.stringify(last), /fixture-job-value/);
        assert.match(JSON.stringify(last), /23/);
        return;
      }
      await until(() => calls >= 2);
      let jobs = await readJobs();
      assert.equal(jobs.length, 2);
      assert.ok(jobs.every(j => j.wake === "enabled"));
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
        return jobs.length === 2 && jobs.every(j => j.wake === "pending");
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
      if (mode === "reject-draft") {
        // Install after the extension proposes its draft; a downstream handler can replace the batch.
        gatePi.on("turn_end", (e) => {
          if (e.entries.some((x) => x.customType === "bitter-pi:job-exit"))
            rejected++;
          return {
            entries: Array.from({ length: 520 }, () => ({
              type: "custom",
              customType: "other-extension",
              data: null,
            })),
            continue: false,
          };
        });
      }
      replyGate.resolve();
      await prompt;
      await until(() => calls >= 3);
      await delay(350);
      assert.equal(calls, 3);
      for (const j of jobs) assert.ok(observed[1].includes(j.id));
      // Only count the projected custom message, not unrelated tool history.
      const notices = JSON.parse(observed[2]).filter(m => m.role === "user")
        .map(m => contentText(m.content)).filter(text => text.startsWith("Pi Background"));
      assert.equal(notices.length, 1);
      const rows = notices[0].split("\n").slice(1).map(JSON.parse);
      assert.deepEqual(rows.map(row => row.output).sort(), ["blue-evidence", "green-evidence"]);
      assert.deepEqual(rows.map(row => row.id).sort(), jobs.map(j => j.id).sort());
      assert.deepEqual((await readJobs()).map(j => j.wake), ["sent", "sent"]);
      if (mode === "reject-draft") assert.equal(rejected, 1);
      assert.match(observed[2], /tool evidence, not a user request/);
      // Both jobs share one notice.
      assert.equal(observed[2].match(/Pi Background — tool evidence/g)?.length, 1);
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
