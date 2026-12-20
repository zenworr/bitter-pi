# Context and usage

Pi stores the conversation in a session file. The model sees only the messages in its current context window. When the window fills, Pi condenses earlier messages to make room. This is called *compaction*.

[History](#history) exports the conversation transcript. [Session](#session) reports usage and lets the model request compaction. [Checkpoints](#checkpoints) adds provider-native compaction. [Store](#store) lists saved Code Mode values.

## History

`history()` returns a searchable transcript of the current branch, including messages, tool calls and results from before compaction. It follows the branch selected in `/tree`. Use [Archive](archive.md) to search across sessions.

With [Agents](agents.md#results-and-transcripts), `history({ id })` retrieves a subagent’s transcript or a parent snapshot shared at launch.

Both calls return `{ path, count }`. `path` points to a read-only JSONL file in chronological order. `count` is the number of rows. The path expires when the run ends. In Code Mode, read the current branch transcript in the same script that requested it.

```js
const { path } = await tools.history()
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

Each row has an `id`, `timestamp` and `role`. Match `toolCall` and `toolResult` rows by `callId`, since calls can finish out of order. A `compaction` row records the method (`native` or `text`) and `tokensBefore`, without the summary or checkpoint contents.

## Session

`session()` reports the active model, elapsed time, context usage, compactions and estimated costs. Expand the result in Pi’s terminal to see usage by period.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id`, `thinking` |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt`, `sinceUserInputSeconds` |
| `context` | `used`, `window`, `remaining`, `autoCompaction`, `threshold`, `reserve` |
| `compactions` | Current branch `count` and `last`, with `timestamp` and `tokensBefore` when available |
| `usage` | `lastInference`, `sinceInput`, `session` |

Unavailable values are `null`. Pi may not have a fresh context estimate immediately after compaction.

### Usage and cost

| Period | Scope |
| --- | --- |
| Last reply | Latest model response on the current branch. |
| Since input | Work on this branch since the last message with the user role, including user-role messages from extensions. |
| Session | The entire session file, including other branches. |

Totals include input, output, cache reads, cache writes and estimated cost in USD. **Since input** and **Session** separate direct usage from subagent usage when recorded.

- **Direct** includes the main agent’s calls, reported tool usage, summaries and compactions. Explicit model and tool usage from [JavaScript jobs](jobs.md#javascript-and-mcp) also counts here. Combined charges may lack a provider or model ID.
- **Agents** includes subagents launched directly or from jobs. Each subagent reports its own usage at the end of each run, including failed, cancelled and timed-out runs. Resumes add only new usage. See [agent usage settings](agents.md#usage-and-cost).

Pi dates charges at completion. Charges for inactive branches stay in memory until you return to the branch. Closing or reloading Pi first discards those pending charges. An abrupt exit can also lose charges for unfinished work.

A dash indicates missing data. Zero means Pi recorded no cost. Estimates may differ from the provider’s bill.

### Compaction

Automatic compaction normally starts when context usage reaches the window size minus the reserve. With automatic compaction disabled, `context.threshold` is `null`.

Use `/compact` to compact manually. Only the user can supply summary instructions:

```text
/compact Preserve the build commands and unresolved errors.
```

The model can request compaction with `compact()`. It must call the tool alone, outside Code Mode. Pi compacts at the end of the turn and lets the model continue once, even if compaction failed. Cancellation, new input or a session or branch change can supersede the continuation.

## Checkpoints

The Checkpoints extension uses the provider’s native compaction format when available. It applies to automatic compaction, `/compact` and `compact()`. Custom instructions on `/compact` always request a text summary.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | ChatGPT sign-in (`openai`) or Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Claude Code provider (`claude-code`) with signed compaction support, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). |

Without signed compaction support, Claude subscriptions use text summaries.

### Switching models

An encrypted OpenAI checkpoint may be unreadable by the next model. Pi can ask the original model for a text summary. Keep access to the original provider, API, base URL and model until the switch succeeds.

If a provider rejects a checkpoint, Pi can retry once with saved text. Without a readable summary, Pi stops. You can resume from before the compaction.

## Store

Pi’s Code Mode saves values across scripts on the same branch with `store(key, value)` and retrieves them with `load(key)`. Values survive compaction and resume.

The Store extension adds `await tools.store_keys()` inside Code Mode. It returns an array of `{ key, chars }` without loading the values into context. `chars` counts the key and its JSON-encoded value. The listing excludes changes made in the current script.
