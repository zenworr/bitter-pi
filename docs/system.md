# System prompt

Use System to tell the model what it can do without prescribing how to organize the work. It replaces Pi’s default system prompt but keeps project instructions, skills and guidance from other extensions. It doesn’t grant access to any tools.

For example, the model learns that a completion notice is read once and may omit the result. It can keep working and retrieve the result later by ID, as often as it needs. The [`wait` tool](coordination.md#wait) explains how to get either one.

## Configuration

To add a project rule and keep Bitter Pi’s prompt, put it in `.pi/APPEND_SYSTEM.md` in a trusted project. To try it for one session, start Pi with the rule on the command line:

```sh
pi --append-system-prompt "Run the integration tests against the local database only."
```

Use `~/.pi/agent/` for personal instructions across projects. If both directories contain a file with the same name, Pi uses the project file.

| What you want | File | Command line |
| --- | --- | --- |
| Add instructions | `APPEND_SYSTEM.md` | `pi --append-system-prompt "…"` |
| Replace the prompt | `SYSTEM.md` | `pi --system-prompt "…"` |

**Your own prompt takes precedence.** If you supply `SYSTEM.md` or an explicit prompt override, System leaves the main session’s prompt alone. To keep Pi’s default instead, run `pi config` in a terminal, disable `extensions/system.ts` and start a new session.

### What changes during a run

**Context limits.** System tells the model when Pi will compact the conversation and how much recent text it aims to keep. With Session enabled, it also explains [the reading after each turn](context.md#what-the-model-sees-after-each-turn). For example:

> Pi automatically compacts above 255,616 tokens. Compaction summarizes older messages while keeping approximately 20,000 tokens of recent messages verbatim.

The numbers come from Pi’s settings, including per-model overrides. Changing models or compaction settings updates the next request. If a virtual model routes each request separately, System gives the reserve to subtract from the destination model’s window instead of assuming a fixed window.

**Tools.** Pi updates the tool declarations on the next model request. System refreshes its tool summary and instructions at the start of the next run. Until then, the prompt can still mention a removed tool or lack instructions for one loaded by `tool_search`.

**Subagents.** A subagent whose profile replaces the parent’s instructions gets its own compaction settings and the reading explanation when Session is enabled. The [profile](agents.md#instructions-and-conversation-access) determines whether the agent inherits project instructions. The `inherit_context` argument separately controls whether the parent shares its conversation.

Tool descriptions still explain these choices when System is off. For instance, `job_run` explains under `code` that agents launched by a JavaScript job stop when the program exits.

## Comparing the prompts

These excerpts show what Pi sends with Code Mode and the other Bitter Pi extensions enabled. Only the prompt changes. Both configurations give the model the same tools.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch. |
| — | You can inspect and control the user’s browser when access is enabled. |
| — | You can inspect and control the user’s desktop when access is enabled. |

The [request size benchmark](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#request-size) measures how much context the prompt and tool definitions use.
