# System

System replaces Pi’s default system prompt with one that tells the model what it can do and leaves out advice on how to work. Your project instructions, skills and guidance from other extensions stay in place. The prompt doesn’t grant access to any tools.

For example, the model learns that Code Mode can call tools concurrently. It isn’t told to batch its calls. That depends on the task.

## Adding your own instructions

System works alongside your own rules. To add one for a project, put it in `.pi/APPEND_SYSTEM.md` in a trusted project. To try it for one session, pass it on the command line:

```sh
pi --append-system-prompt "Run the integration tests against the local database only."
```

| What you want | File | Command line |
| --- | --- | --- |
| Add instructions | `APPEND_SYSTEM.md` | `pi --append-system-prompt "…"` |
| Replace the prompt | `SYSTEM.md` | `pi --system-prompt "…"` |

For instructions that apply to all your projects, put the file in `~/.pi/agent/` instead. If both directories have a file with the same name, Pi uses the project’s.

**A prompt you supply takes precedence.** With a `SYSTEM.md` or an explicit `--system-prompt`, System leaves the main session’s prompt alone.

To go back to Pi’s default prompt, run `pi config`, disable `extensions/system.ts` and start a new session. Tool descriptions still explain how each tool behaves when System is off.

## What the prompt includes

**Context limits.** The model learns when Pi will compact the conversation and how much recent text Pi aims to keep. For example:

> Pi automatically compacts above 255,616 tokens. Compaction summarizes older messages while keeping approximately 20,000 tokens of recent messages verbatim.

The numbers come from your Pi settings, including per-model overrides, and update on the next request if you change the model or the settings. If a virtual model picks a destination for each request, System gives the reserve to subtract from that model’s window instead. With Session enabled, the prompt also explains [the reading after each turn](context.md#what-the-model-sees-after-each-turn).

**Tools.** System summarizes the available tools at the start of each run. If a tool is added or removed during a run, Pi updates its declaration on the next request, but the summary can be out of date until the next run.

**Subagents.** A subagent with its own instructions still learns its compaction limits. Its [profile](agents.md#instructions-and-conversation-access) decides whether it also inherits your project instructions.

## Comparing the prompts

These excerpts show what Pi sends with Code Mode and the other Bitter Pi extensions enabled. Both configurations have the same tools. Only the prompt differs.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch. |
| — | You can inspect and control the user’s browser when access is enabled. |
| — | You can inspect and control the user’s desktop when access is enabled. |

The [request size benchmark](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#request-size) measures how much context the prompt and tool definitions use.
