# System prompt

The System extension replaces Pi’s default system prompt. It describes the available tools and leaves decisions about delegation, tool use and context management to the model.

System explains [the reading after each turn](context.md#what-the-model-sees-after-each-turn) when Session provides it. It also tells the model when automatic compaction starts and how many recent tokens Pi aims to keep. For example:

> Pi automatically compacts above 255,616 tokens. Compaction summarizes older messages while keeping approximately 20,000 tokens of recent messages verbatim.

The numbers follow Pi’s settings, including per-model overrides. A model or compaction setting change updates the next request. If a virtual model chooses a destination for each request, the prompt gives the reserve to subtract from the destination’s window instead of assuming a fixed window.

A subagent with its own profile and Session enabled gets the explanation and its own compaction settings, not the parent’s instructions. A personal `SYSTEM.md` or an explicit prompt override in the main session still takes precedence over System.

System keeps project instructions, skills and guidance from other extensions. If the tool set changes during a run, Pi updates the tool declarations on the next model request. System updates the prompt’s tool summary and instructions only when the next run starts. Until then, the prompt may still mention removed tools or omit instructions for tools loaded by `tool_search`.

The prompt explains how the available tools fit together. For example, a completion notice is a message the agent receives once. The result remains available by ID. The `wait` tool explains how to retrieve either one.

Argument descriptions explain the consequences of a choice. On `agent_run`, the profile determines whether the worker receives project instructions. `inherit_context` controls [conversation sharing](agents.md#instructions-and-conversation-access) separately. On `job_run`, the `code` argument explains that any agents the program launches stop when it exits. These details remain available with System disabled.

## Configuration

Put instruction files in `~/.pi/agent/` for all sessions or in `.pi/` for a trusted project. If both directories contain a file with the same name, Pi uses the project file.

| Effect | File | Command line |
| --- | --- | --- |
| Append instructions | `APPEND_SYSTEM.md` | `pi --append-system-prompt "…"` |
| Use your own system prompt | `SYSTEM.md` | `pi --system-prompt "…"` |

To keep Pi’s default prompt, run `pi config` in a terminal, disable `extensions/system.ts` and start a new Pi session.

## Comparing the prompts

Excerpts from Pi 1.11.0 with Code Mode and the other Bitter Pi extensions enabled. Both configurations expose the same tools.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch. |
| — | You can inspect and control the user’s browser when access is enabled. |
| — | You can inspect and control the user’s desktop when access is enabled. |

The [request size benchmark](../benchmarks/README.md#request-size) measures how much context the prompt and tool definitions use.
