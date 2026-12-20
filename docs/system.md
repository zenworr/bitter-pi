# System prompt

The System extension replaces Pi’s default system prompt. It describes the available tools and leaves decisions about delegation, tool use and context management to the model.

System preserves project instructions, skills and guidance from other extensions. It updates the prompt at the start of each run to reflect the active tools. Changes to tool definitions take effect immediately.

When Browser is enabled, Pi lists `browser` in Code Mode or exposes it directly if Code Mode is off. System doesn’t repeat its description.

## Configuration

| Setting | Effect |
| --- | --- |
| `APPEND_SYSTEM.md` or `--append-system-prompt` | Append instructions to the active prompt. |
| `SYSTEM.md` or `--system-prompt` | Use your own prompt instead of Bitter Pi’s. |
| Disable `extensions/system.ts` in `pi config` | Keep Pi’s default prompt. Run `/reload` to apply the change. |

## Comparing the prompts

Excerpts from Pi 1.10.0 with Code Mode and the other Bitter Pi extensions enabled. Both configurations expose the same tools.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch. |

## Initial context size

With Browser enabled and the same 15 tool declarations, Pi’s default prompt took an estimated 657 tokens and Bitter Pi’s took 588. The first input JSON, including tool definitions and the user message, took 3,790 and 3,726 tokens respectively. The [request size benchmark](../benchmarks/README.md#request-size-and-cache-reuse) also measures Pi without any Bitter Pi extensions.
