// End-to-end test for `toolDescriptionMode` (#91): settings file → sanitize →
// applier → registration-time description pick. Instantiates the real extension
// with a mock pi (same pattern as print-mode.test.ts) inside a temp cwd, then
// inspects the registered Agent tool's description.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setDefaultsDisabled, setToolDescriptionMode } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";

const EXAMPLE_TEMPLATE = fileURLToPath(new URL("../examples/agent-tool-description.md", import.meta.url));

function makePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();

  return {
    pi: {
      registerMessageRenderer: vi.fn(),
      registerTool: vi.fn((tool: any) => {
        tools.set(tool.name, tool);
      }),
      registerCommand: vi.fn(),
      registerEntryRenderer: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn(),
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, handler);
      }),
      events: {
        emit: vi.fn(),
        on: vi.fn(() => vi.fn()),
      },
      appendEntry: vi.fn(),
      sendMessage: vi.fn(),
    } as any,
    tools,
    handlers,
  };
}

describe("toolDescriptionMode", () => {
  let tmpDir: string;
  let hermeticAgentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;
  let shutdown: (() => Promise<void>) | undefined;

  function setup(settings?: Record<string, unknown>, beforeInstantiate?: () => void) {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-tooldesc-"));
    // Isolate global settings (getAgentDir / ~/.pi) so the dev's real
    // subagents.json can't leak into the "default is full" assertion.
    hermeticAgentDir = mkdtempSync(join(tmpdir(), "pi-tooldesc-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = hermeticAgentDir;
    process.env.HOME = hermeticAgentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    if (settings) {
      writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify(settings));
    }
    beforeInstantiate?.();
    process.chdir(tmpDir);

    const { pi, tools, handlers } = makePi();
    subagentsExtension(pi);
    shutdown = async () => {
      await handlers.get("session_shutdown")?.({}, { hasUI: false, ui: {} } as any);
    };
    return tools;
  }

  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    // applySettings only applies keys that are PRESENT, so a subagents.json
    // without `worktreeIsolation` leaves the module singleton wherever the
    // previous test left it. Reset it so each setup()'s settings decide, and
    // so the "default" assertions below really test the default.
    setWorktreeIsolationEnabled(true);
    setDefaultsDisabled(false);
    setToolDescriptionMode("full");
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(hermeticAgentDir, { recursive: true, force: true });
  });

  function writeProfile() {
    mkdirSync(join(tmpDir, ".pi", "agents"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "agents", "audit.md"),
      "---\ndescription: Check code. Report defects.\nmodel: provider/pin\nthinking: high\ninherit_context: false\n---\nReview.\n");
  }

  it.each([undefined, "tiny"])("defaults to full profile descriptions for mode %s", mode => {
    const tools = setup({ toolDescriptionMode: mode }, writeProfile);
    expect(tools.get("Agent").description).toContain("- audit: Check code. Report defects.");
  });

  it("compact mode shortens descriptions without losing types or scope", () => {
    const tools = setup({ toolDescriptionMode: "compact" }, writeProfile);
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain("- general-purpose:");
    expect(desc).toContain("- Explore:");
    expect(desc).toContain("- audit: Check code. (built-ins:");
    expect(desc).not.toContain("Report defects.");
    expect(desc.length).toBeLessThan(1600);
  });

  it.each(["full", "compact"])("%s distinguishes profile pins from available call options", mode => {
    const tool = setup({ toolDescriptionMode: mode }, writeProfile).get("Agent");
    const pins = tool.description.split("\n").find((line: string) => line.startsWith("- audit:"));
    expect(pins).toMatch(/pinned:.*model=provider\/pin.*thinking=high.*inherit_context=false/);
    expect(tool.description).toMatch(/pins override/i);
    expect(tool.description).not.toMatch(/Usage notes|Writing the prompt|self-contained/);
    const props = tool.parameters.properties;
    expect(props).not.toHaveProperty("max_turns");
    expect(props.resume.description).toMatch(/ID.*handle/i);
    expect(props.run_in_background.description).toMatch(/default.*(true|false)/i);
    expect(props.model.description).toMatch(/provider\/model/i);
    expect(props.thinking.description).toContain("high");
    expect(props.inherit_context.description).toMatch(/parent.*history/i);
  });

  it("custom mode renders the project template with placeholders substituted", () => {
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(
        join(tmpDir, ".pi", "agent-tool-description.md"),
        "My agents:\n{{typeList}}\n\nGlobal dir: {{agentDir}}\nUnknown: {{nope}}\nCost: $& stays literal",
      );
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain("My agents:");
    expect(desc).toContain("- general-purpose:"); // {{typeList}} expanded
    expect(desc).toContain(`Global dir: ${hermeticAgentDir}`); // {{agentDir}} expanded
    expect(desc).toContain("Unknown: {{nope}}"); // unknown placeholder left verbatim
    expect(desc).toContain("Cost: $& stays literal"); // no $-pattern expansion
    expect(desc).not.toContain("## Usage notes");
  });

  it("custom mode falls back to the global file when no project file exists", () => {
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(join(hermeticAgentDir, "agent-tool-description.md"), "GLOBAL CUSTOM\n{{compactTypeList}}");
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain("GLOBAL CUSTOM");
    expect(desc).toMatch(/- Explore: .*\(built-ins: read/);
  });

  it("{{scheduleGuideline}} expands to the schedule bullet when scheduling is on (default)", () => {
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(join(tmpDir, ".pi", "agent-tool-description.md"), "RULES:{{scheduleGuideline}}\nEND");
    });
    const desc: string = tools.get("Agent").description;
    // The expansion carries its own leading "\n- " bullet.
    expect(desc).toMatch(/RULES:\n- schedule .*background/i);
  });

  it("{{scheduleGuideline}} expands to the empty string when scheduling is disabled", () => {
    const tools = setup({ toolDescriptionMode: "custom", schedulingEnabled: false }, () => {
      writeFileSync(join(tmpDir, ".pi", "agent-tool-description.md"), "RULES:{{scheduleGuideline}}\nEND");
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain("RULES:\nEND");
    expect(desc).not.toContain("schedule");
  });

  it("{{isolationGuideline}} expands to the isolation bullet when worktrees are on (default)", () => {
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(join(tmpDir, ".pi", "agent-tool-description.md"), "RULES:{{isolationGuideline}}\nEND");
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain('RULES:\n- isolation: "worktree"');
  });

  it("{{isolationGuideline}} expands to the empty string when worktree isolation is disabled", () => {
    const tools = setup({ toolDescriptionMode: "custom", worktreeIsolation: false }, () => {
      writeFileSync(join(tmpDir, ".pi", "agent-tool-description.md"), "RULES:{{isolationGuideline}}\nEND");
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).toContain("RULES:\nEND");
    expect(desc).not.toContain("isolation");
  });

  it("every documented placeholder is replaced — no {{ }} residue", () => {
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(
        join(tmpDir, ".pi", "agent-tool-description.md"),
        "A {{typeList}} B {{compactTypeList}} C {{agentDir}} D {{scheduleGuideline}} E {{isolationGuideline}} F",
      );
    });
    const desc: string = tools.get("Agent").description;
    expect(desc).not.toContain("{{");
    expect(desc).not.toContain("}}");
  });

  it("the shipped example template renders byte-identical to the full description", async () => {
    // Guards examples/agent-tool-description.md against going stale: it must
    // reproduce the full description exactly. If you edit one, edit the other.
    const example = readFileSync(EXAMPLE_TEMPLATE, "utf-8");
    const tools = setup({ toolDescriptionMode: "custom" }, () => {
      writeFileSync(join(tmpDir, ".pi", "agent-tool-description.md"), example);
    });
    const customDesc: string = tools.get("Agent").description;

    // Second instance in the same hermetic cwd, flipped to full mode.
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ toolDescriptionMode: "full" }));
    const second = makePi();
    subagentsExtension(second.pi);
    try {
      expect(customDesc).toBe(second.tools.get("Agent").description);
    } finally {
      await second.handlers.get("session_shutdown")?.({}, { hasUI: false, ui: {} } as any);
    }
  });

  it("custom mode without a file falls back to the full description with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tools = setup({ toolDescriptionMode: "custom" }, writeProfile);
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- audit: Check code. Report defects.");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("no agent-tool-description.md found"));
    } finally {
      warn.mockRestore();
    }
  });

  it("describes cancellation, steering and delivery without adding delegation guidelines", () => {
    const tools = setup();
    for (const name of ["Agent", "get_subagent_result", "stop_subagent", "steer_subagent"]) {
      const tool = tools.get(name);
      expect(tool.outputSchema).toBeDefined();
      expect(tool.promptGuidelines ?? []).toEqual([]);
      expect(tool.promptSnippet).toMatch(/^[^\n]+$/);
    }
    expect(tools.get("stop_subagent").description).toMatch(/cancel.*children/i);
    expect(tools.get("steer_subagent").description).toMatch(/without cancell/i);
    expect(tools.get("Agent").description).toMatch(/background.*ID.*preview.*foreground.*result/i);
    const result = tools.get("get_subagent_result");
    expect(result.description).toMatch(/suppress.*notification/i);
    expect(result.parameters.properties).not.toHaveProperty("verbose");
    expect(result.parameters.properties.wait.description).toMatch(/true.*all.*any.*unread/i);
  });

  // README:87 promises that disabling scheduling "removes `schedule` from the
  // `Agent` tool spec (no LLM-context cost)". Only the {{scheduleGuideline}}
  // TEXT expansion was tested — nothing asserted the schema itself, so the
  // parameter could keep costing tokens (and stay callable) while the prose
  // claimed otherwise.
  describe("schedulingEnabled gates the schedule parameter", () => {
    const props = (tools: Map<string, any>) =>
      Object.keys(tools.get("Agent").parameters?.properties ?? {});

    it("advertises `schedule` by default", () => {
      expect(props(setup())).toContain("schedule");
    });

    it("removes `schedule` from the tool schema when scheduling is disabled", () => {
      const names = props(setup({ schedulingEnabled: false }));
      expect(names).not.toContain("schedule");
      // The rest of the parameter surface is untouched — this gates one field,
      // not the tool.
      expect(names).toEqual(expect.arrayContaining(["prompt", "description", "subagent_type"]));
    });
  });

  // The schema half of `worktreeIsolation: false` shipped without the prose
  // half: `isolationParam` dropped the field while both descriptions kept
  // telling the model to pass it. Nothing rejects the undeclared key (TypeBox
  // sets no additionalProperties: false) and, by design, nothing notes the
  // downgrade on the result — so the model had every reason to report a
  // `pi-agent-*` branch that was never created. Schema and prose have to move
  // together, which is why both are asserted here.
  describe("worktreeIsolation gates the isolation parameter and its prose", () => {
    const props = (tools: Map<string, any>) =>
      Object.keys(tools.get("Agent").parameters?.properties ?? {});

    it("advertises worktree semantics in the isolation parameter", () => {
      const tools = setup();
      expect(props(tools)).toContain("isolation");
      expect(tools.get("Agent").parameters.properties.isolation.description).toMatch(/worktree.*without.*uncommitted/i);
    });

    it("drops both when worktree isolation is disabled", () => {
      const tools = setup({ worktreeIsolation: false });
      const names = props(tools);
      expect(names).not.toContain("isolation");
      expect(tools.get("Agent").description).not.toContain("isolation");
      // One field, not the tool — and the neighbouring gate is unaffected.
      expect(names).toEqual(expect.arrayContaining(["prompt", "description", "subagent_type", "schedule"]));
    });

    it("keeps the isolation parameter in compact mode", () => {
      const enabled = setup({ toolDescriptionMode: "compact" });
      expect(props(enabled)).toContain("isolation");
    });

    it("compact mode says nothing about isolation when disabled", () => {
      const tools = setup({ toolDescriptionMode: "compact", worktreeIsolation: false });
      expect(tools.get("Agent").description).not.toContain("isolation");
      expect(props(tools)).not.toContain("isolation");
      expect(props(tools)).toContain("resume");
    });
  });

  // The tool description is the only thing the orchestrator LLM knows about an
  // agent's capabilities before spawning it. `tools: none` and an `ext:`-only
  // `tools:` both parse to zero built-ins (custom-agents.ts parseToolsField),
  // and test/fixtures/.pi/agents/tools-none.md pins that the *runtime* really
  // does drop every built-in. So the description must not claim otherwise —
  // an agent advertised as having `bash` that cannot run `bash` gets routed
  // work it can only fail at.
  describe("tool scope suffix reflects the real built-in set", () => {
    function withAgent(name: string, frontmatter: string, settings?: Record<string, unknown>) {
      const extra = frontmatter ? `${frontmatter}\n` : "";
      return setup(settings, () => {
        mkdirSync(join(tmpDir, ".pi", "agents"), { recursive: true });
        writeFileSync(
          join(tmpDir, ".pi", "agents", `${name}.md`),
          `---\ndescription: ${name} agent.\n${extra}---\n\nBody.\n`,
        );
      });
    }

    it("`tools: none` never claims the full built-in set", () => {
      const tools = withAgent("quiet", "tools: none");
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- quiet: quiet agent. (built-ins: none; extensions: dynamic");
    });

    it("reports extension tools off for an isolated or extension-free agent", () => {
      for (const fm of ["tools: none\nextensions: false", "tools: none\nisolated: true"]) {
        const tools = withAgent("silent", fm);
        expect(tools.get("Agent").description).toContain("- silent: silent agent. (built-ins: none; extensions: off");
      }
    });

    it("`tools: none` with extensions loaded is not described as having no tools", () => {
      // Zero built-ins is not zero tools: test/fixtures/.pi/agents/tools-none.md
      // pins that such an agent still surfaces alpha_read, alpha_write, beta_tool.
      // Saying "none" understates it and routes work away from the only agent
      // that could do it — the mirror of the bug this suffix used to have.
      const tools = withAgent("probe", 'tools: none\nextensions: "./ext-alpha.mjs"');
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- probe: probe agent. (built-ins: none; extensions: dynamic)");
    });

    it("an ext:-only `tools:` is described by what it actually has", () => {
      const tools = withAgent("extonly", 'tools: "ext:probe.mjs"');
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- extonly: extonly agent. (built-ins: none; extensions: dynamic)");
    });

    it("compact mode shares the suffix builder and must not diverge", () => {
      const tools = withAgent("quiet", "tools: none\nextensions: false", { toolDescriptionMode: "compact" });
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- quiet: quiet agent. (built-ins: none; extensions: off)");
    });

    it("an omitted `tools:` still renders as * — absent means all built-ins", () => {
      // Guards the fix from over-correcting: undefined (inherit everything,
      // as the shipped defaults do) is not the same as [] (explicitly zero).
      const tools = withAgent("broad", "");
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- broad: broad agent. (built-ins: *; extensions: dynamic)");
    });

    it("a narrowed `tools:` still lists the names it actually has", () => {
      const tools = withAgent("narrow", "tools: read, grep");
      const desc: string = tools.get("Agent").description;
      expect(desc).toContain("- narrow: narrow agent. (built-ins: read, grep; extensions: dynamic)");
    });
  });

  describe("workflowToolExposure picks where the SubagentWorkflow reference lives", () => {
    it("skill points at the skill instead of carrying the reference", () => {
      const desc: string = setup({ workflowToolExposure: "skill" }).get("SubagentWorkflow").description;
      expect(desc).toContain("load the `workflow-authoring` skill (read `");
      expect(desc).not.toContain("Script body hooks:");
    });

    it("defaults to inline: the reference in place of the pointer, roster still rendered", () => {
      // A model can skip the pointer — one did in a manual run — so by default
      // the reference is in the description it cannot avoid reading.
      const desc: string = setup().get("SubagentWorkflow").description;
      expect(desc).not.toContain("Before writing a script, load the `workflow-authoring` skill");
      expect(desc).toContain("# Workflow authoring reference");
      expect(desc).toContain("Script body hooks:");
      expect(desc).toContain("## Resume");
      // The skill's frontmatter is for pi's loader, not the model.
      expect(desc).not.toContain("name: workflow-authoring");
      expect(desc).not.toContain("{{typeList}}");
      expect(desc).toContain("- general-purpose:");
    });

    it("deferred carries the inline reference: a pointer would cost a second round trip after the search", () => {
      const desc: string = setup({ workflowToolExposure: "deferred" }).get("SubagentWorkflow").description;
      expect(desc).toContain("Script body hooks:");
      expect(desc).not.toContain("Before writing a script, load the `workflow-authoring` skill");
    });

    it("inline and deferred tell the model not to load the listed skill they already carry", () => {
      // pi lists the skill in the system prompt too; without this line a model
      // read SKILL.md on top of the identical inline body.
      const lead = "Do not load the `workflow-authoring` skill: its full text follows.";
      const inline: string = setup().get("SubagentWorkflow").description;
      const deferred: string = setup({ workflowToolExposure: "deferred" }).get("SubagentWorkflow").description;
      const skill: string = setup({ workflowToolExposure: "skill" }).get("SubagentWorkflow").description;
      expect(inline).toContain(`${lead}\n\n# Workflow authoring reference`);
      expect(deferred).toContain(lead);
      expect(skill).not.toContain(lead);
    });

    it("an invalid value is dropped — the inline default", () => {
      const desc: string = setup({ workflowToolExposure: "both" }).get("SubagentWorkflow").description;
      expect(desc).toContain("Script body hooks:");
      expect(desc).not.toContain("Before writing a script, load the `workflow-authoring` skill");
    });
  });
});
