# System prompt

The System extension replaces Pi’s default system prompt. It describes the available tools and leaves decisions about delegation, tool use and context management to the model.

System preserves project instructions, skills and guidance from other extensions. It updates the prompt at the start of each run to reflect the active tools. Changes to tool definitions take effect immediately.

## Configuration

| Setting | Effect |
| --- | --- |
| `APPEND_SYSTEM.md` or `--append-system-prompt` | Append instructions to the active prompt. |
| `SYSTEM.md` or `--system-prompt` | Use your own prompt instead of Bitter Pi’s. |
| Disable `extensions/system.ts` in `pi config` | Keep Pi’s default prompt. Run `/reload` to apply the change. |

## Comparing the prompts

Excerpts from Pi 1.10.0 with Code Mode and the other seven Bitter Pi extensions enabled. Both configurations expose the same tools.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. You can batch tool calls in one script, run independent calls concurrently and pass results from one call to the next. You can filter results before they enter your context and store values for later scripts on this branch. |
