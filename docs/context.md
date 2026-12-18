# Context and history

When Pi compacts a conversation, the model gets a shorter account of earlier work. The original messages and tool results are still in the session file. [History](#history) lets the model look them up, [Session](#session) tells it how much room it has left and [Checkpoints](#checkpoints) controls how Pi compacts the conversation.

## History

`history({})` gives the model a searchable transcript of the current branch, including messages, tool calls and results from before compaction. For other sessions or projects, use [Archive](archive.md). For a subagent’s conversation, see [Agents](agents.md#results-and-evidence).

The tool returns `{ path, count }`. The path points to a read-only file with one JSON object per line (JSONL), oldest first. `count` is the number of rows. The file lasts until the end of the run. In Code Mode, read it in the same script that requested it.

For example, this script finds the first three rows that mention a ticket:

```js
const { path } = await tools.history({})
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

To match a tool call to its result, look for the same `callId` on both rows. Calls can finish out of order.

A row with `role: "compaction"` marks where Pi compacted the conversation. It gives the entry ID, timestamp, method (`native` or `text`) and token count before compaction (`tokensBefore`). The transcript omits the summary and provider checkpoint data. [Agent transcripts](agents.md#results-and-evidence) and individual Pi sessions from Archive use the same format.

## Session

The model can call `session({})` directly or from Code Mode to check the model in use, reasoning effort, time, remaining context and estimated costs. The result also shows how often Pi has compacted this branch and when it last did so.

When automatic compaction is on, Pi compacts once usage exceeds the threshold shown in the result. Immediately afterwards Pi may not have a fresh context estimate.

### Reading the usage totals

Expand the Session result to see tokens and estimated costs. The three rows cover different parts of the conversation:

| Display | Field | What it covers |
| --- | --- | --- |
| Last reply | `lastInference` | The latest assistant response on this branch. |
| Since input | `sinceInput` | Work on this branch since the last user message. A message sent by an extension with the user role counts too. |
| Session | `session` | The entire session file, including branches you’ve left. |

When subagents report usage, the last two totals include their work. **Direct** includes calls to tools and models from [JavaScript jobs](jobs.md#javascript-and-mcp). **Agents** includes subagents launched by those jobs. A subagent’s entire charge appears when its run ends, even if it started before your latest message.

A dash (`null` in the tool result) means a value is unavailable. A cost of zero means Pi recorded zero, which may differ from what your provider bills. See [how Pi counts usage](session-plan.md) for details.

### Requesting compaction

You can run `/compact` yourself or let the model request compaction with `compact({})`. The model must call the tool on its own, outside Code Mode, because compaction ends the current turn.

When the model requests compaction, Pi lets it continue once, even if compaction fails. Cancelling, changing branches or starting another turn prevents that continuation. That continuation doesn’t count as user input. To tell Pi what to keep in a summary, use `/compact <instructions>` yourself.

## Checkpoints

By default, Pi summarizes earlier messages as text. Checkpoints lets Pi use a supported model’s native compaction format instead. This applies to automatic compaction, `/compact` and `compact({})`. Providing instructions with `/compact <instructions>` always requests a text summary.

Choose the Pi provider that matches how you sign in:

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | Sign in with ChatGPT (`openai`) or use Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Use your Claude subscription through Claude Code (`claude-code`). |

For Claude Code, install a Pi provider that supports signed compaction, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). Without that support, Pi uses a text summary. The Anthropic API works directly in Pi.

### Switching models

OpenAI checkpoints can be encrypted. If you switch models, Pi may need to ask the original model for a readable summary. Keep access to the original provider, API, base URL and model until the switch succeeds.

If a provider rejects a checkpoint, Pi can retry once with saved text. Without a readable summary, Pi stops. You can resume from before the compaction.

## Store

Code Mode scripts can save values for later scripts on the same branch. `await tools.store_keys({})` lists the saved keys and the size of each value in characters without loading the values into the model’s context.

## System

System replaces the default instructions Pi gives the model at the start of a run. It describes the capabilities available then, whether you sent a message or an extension started the run. See the [prompt comparison](../README.md#system).

Your project instructions, skills, model name, working directory and instructions from other extensions remain in the prompt. Pi supplies the same tool definitions and updates them immediately if the available tools change. System refreshes its description at the start of the next run. In Code Mode’s `only` mode, Pi lists tools available to scripts in its own Code Mode section.

To customize the prompt:

- `SYSTEM.md` or `--system-prompt` replaces the prompt, taking precedence over System.
- `APPEND_SYSTEM.md` or `--append-system-prompt` adds instructions to the prompt you’re using.
- To return to Pi’s default prompt, disable `extensions/system.ts` in `pi config` and run `/reload`, or omit that path from your [package entry](../README.md#installing-individual-extensions).
