import test from "node:test";
import assert from "node:assert/strict";
import extension from "../../extensions/jobs.ts";

test("background menu and direct commands share status and retry actions", async () => {
  const commands = new Map();
  extension({
    events: { on() {} },
    on() {},
    registerTool() {},
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  const cmd = commands.get("background");
  assert.deepEqual(
    cmd.getArgumentCompletions("s").map((a) => a.value),
    ["status"],
  );
  assert.deepEqual(
    cmd.getArgumentCompletions("").map((a) => a.value),
    ["status", "retry"],
  );
  // A complete subcommand must not keep a completion open; Pi would apply it instead of running.
  assert.equal(cmd.getArgumentCompletions("status"), null);
  assert.equal(cmd.getArgumentCompletions("retry"), null);
  let choice,
    inspected = 0;
  const prompts = [], notices = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      select: (title, items) => {
        prompts.push(title);
        if (title === "Background") return items[choice];
      },
      custom: () => {
        inspected++;
      },
      notify: (text) => notices.push(text),
    },
  };
  await cmd.handler("", ctx); // dismiss menu
  assert.equal(inspected, 0);
  choice = 0;
  await cmd.handler("", ctx);
  await cmd.handler("status", ctx);
  assert.equal(inspected, 2);
  choice = 1;
  await cmd.handler("", ctx);
  await cmd.handler("retry", ctx);
  assert.equal(inspected, 2);
  assert.deepEqual(prompts, ["Background", "Background", "Background"]);
  assert.deepEqual(notices, Array(2).fill("No background results are waiting for delivery"));
  await cmd.handler("status extra", { ...ctx, mode: "rpc" });
  assert.equal(notices.at(-1), "Use /background status or /background retry");
});
