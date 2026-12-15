import test from "node:test";
import assert from "node:assert/strict";
import extension from "../../extensions/jobs.ts";

test("compact wake shows the label and exit code, not a UUID or raw evidence", () => {
  let render;
  extension({
    events: { on() {} }, on() {}, registerTool() {}, registerCommand() {},
    registerMessageRenderer(_, fn) { render = fn; },
  });
  const row = JSON.stringify({ id: "watch_opaque", label: "Verify", source: "job", outcome: "exit", evidence: '{"exitCode":0}' });
  const view = (expanded, lines = 1) => render({ content: "header\n" + Array(lines).fill(row).join("\n") },
    { expanded }, { fg: (_, s) => s }).render(40).map(s => s.trim());
  assert.deepEqual(view(false), ["Verify exit 0"]);
  assert.deepEqual(view(false, 50), ["50 background results"]);
  assert.match(view(true).join(""), /watch_opaque/);
});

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
