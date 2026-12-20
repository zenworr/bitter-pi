# Long conversations in Pi

The model can see only a limited amount of text at once. That’s its *context window*. As the window fills, Pi usually replaces older messages with a summary. This is called *compaction*. Pi keeps the original messages and tool results in the session file.

## History

> Did the login test fail with the same error before we changed the cookie settings? Compare the two runs.

Even if the summary says only “login test failed,” Pi can use `history()` to find the test commands and compare their output. History follows the current branch of the conversation. If you went back with `/tree` and tried a different fix, it won’t mix in results from the branch you left.

For a different conversation, use [Archive](archive.md). To check a [subagent’s work](agents.md#results-and-evidence), use `history({ id })` with its ID. A subagent with access to the parent conversation can also pass the parent’s ID to read the snapshot shared at launch.

### Searching a transcript

History returns `{ path, count }`. The path points to a read-only file with one JSON object per line, oldest first. `count` is the number of rows. The file lasts until the end of the run. In Code Mode, read it in the same script that requested it.

For example, this script finds the first three mentions of a ticket:

```js
const { path } = await tools.history()
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

A tool call and its result share a `callId`. Match by that ID, since two commands can finish in a different order than they started. A row with `role: "compaction"` marks a cut in the conversation. It records the timestamp, method (`native` or `text`) and `tokensBefore`, without copying the summary or the provider’s checkpoint into the transcript.

## Session

Ask Pi how much room is left in the conversation. The `session()` tool reports the active model, reasoning effort, elapsed time, token usage and the threshold for automatic compaction. Just after compaction, Pi might not have a fresh estimate yet.

### Reading the usage totals

Expand the Session result in the terminal to see token counts and estimated costs. The rows cover different periods:

| Row | What it counts |
| --- | --- |
| Last reply | The latest model response on the current branch. |
| Since input | Work on this branch since the last message with the user role, which can also come from an extension. |
| Session | The whole session file, including branches you’ve left. |

**Direct** includes the main agent’s calls, tool results, summaries and compactions. Explicit model or tool usage reported by [JavaScript jobs](jobs.md#javascript-and-mcp) also counts here. Pi records a provider and model when it can identify them. A combined tool result may have neither.

**Agents** covers subagents, including those started by jobs. By default a subagent reports its own new charges when its run ends, including on cancellation, timeout or failure. For example, if a reviewer uses 1,000 tokens and another 200 on resume, the second run adds 200. Its lifetime total is 1,200. Any agents it started report their own work separately.

Pi dates each charge at completion. A review that started before your latest message can therefore appear in full under **Since input**. If you switch branches, charges for the original branch wait in memory until you return. Reloading or closing Pi first loses those charges. An abrupt exit can also lose charges for unfinished work.

A dash means Pi doesn’t have a value. A cost of zero means Pi recorded zero. Your provider’s bill can differ from either display. For the reporting setting and the difference between `usage` and `ownUsage`, see [Agents](agents.md#usage-and-cost).

<details>
<summary>Fields returned by session()</summary>

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id`, `thinking` |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt`, `sinceUserInputSeconds` |
| `context` | `used`, `window`, `remaining`, `autoCompaction`, `threshold`, `reserve` |
| `compactions` | Branch `count` and `last`, with `timestamp` and `tokensBefore` when available |
| `usage` | `lastInference`, `sinceInput`, `session` |

Unavailable values are `null`. The last two usage rows distinguish `direct` from `subagents` when recorded. Counts include `input`, `output`, `cacheRead`, `cacheWrite` and `costUsd`. Session reads the recorded usage even if the extension that reported it is no longer installed.

</details>

### Requesting compaction

You can let Pi compact automatically, ask it to compact at a natural break in the task or type `/compact` yourself. By default Pi uses the context window minus a reserve to decide when to compact automatically. With automatic compaction off, `threshold` is `null`.

To tell Pi what to keep, give your instructions after the command:

```text
/compact Keep the failing command, its output and the two fixes we ruled out.
```

The model can request compaction with `compact()` but only you can supply summary instructions. Pi needs the current turn to end before it can compact, so the model must call `compact()` alone, outside Code Mode. Pi then lets the model continue once, even if compaction failed. Cancellation, new input or a session or branch change can supersede that continuation.

## Checkpoints

The Checkpoints extension lets Pi use the model provider’s native compaction format when available. This applies to automatic compaction, `/compact` and the model’s `compact()` tool. Adding instructions to `/compact` always requests a text summary.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | Sign in with ChatGPT (`openai`) or use Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Use Claude through a Claude Code provider (`claude-code`). |

For a Claude subscription, install a provider that supports signed compaction, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). Without that support Pi uses text summaries. Anthropic API keys work directly in Pi.

### Switching models

An encrypted OpenAI checkpoint may be unreadable by the next model. Pi can ask the original model for a text summary, so keep access to the original provider, API, base URL and model until the switch succeeds.

If a provider rejects a checkpoint, Pi can retry once with saved text. If there’s no readable summary, Pi stops. You can resume from before the compaction.

## Store

Pi’s Code Mode lets the model save values for other JavaScript calls on the same branch. For example, a script can save a list of failing tests. Later the model can call `await tools.store_keys()` to check what’s available before loading it. Store lists the names and sizes in characters without putting the saved values into the conversation.

## System

The [system prompt](../README.md#system) contains the instructions Pi gives the model. System replaces Pi’s default instructions with a description of the tools the model can use. Your project instructions, skills, working directory, model name and instructions from other extensions stay in the prompt.

Pi updates tool definitions immediately when the available tools change. System refreshes its description at the start of the next run. In Code Mode’s `only` mode, Pi lists tools available to scripts in its own Code Mode section.

To customize the prompt:

- Use `SYSTEM.md` or `--system-prompt` for your own prompt. It takes precedence over System.
- Use `APPEND_SYSTEM.md` or `--append-system-prompt` to add instructions to the current prompt.
- To keep Pi’s default instructions, disable `extensions/system.ts` in `pi config` and run `/reload`, or omit that path when [installing individual extensions](../README.md#installing-individual-extensions).
