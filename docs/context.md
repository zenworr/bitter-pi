# Context and usage

Pi stores the conversation in a session file. The model sees only the messages in its current context window. When the window fills, Pi condenses earlier messages to make room. This is called *compaction*.

[History](#history) exports the conversation transcript. [Session](#session) reports usage and lets the model request compaction. [Checkpoints](#checkpoints) adds provider-native compaction. [Store](#store) lists saved Code Mode values.

## History

`history()` exports the branch selected in `/tree`, including messages, tool calls and results from before compaction. It omits entries explicitly discarded or replaced by a context edit on that branch. Use [Archive](archive.md) to search across sessions.

For saved sessions, `PI_SESSION_FILE` in Pi’s Bash tool points to the raw session file. Unlike the transcript, it includes all branches and checkpoint data.

With [Agents](agents.md#results-and-transcripts), `history({ id })` retrieves a subagent’s transcript or a parent snapshot shared at launch.

Both calls return `{ path, count }`. `path` points to a read-only JSONL file in chronological order. `count` is the number of rows. The path expires when the run ends. In Code Mode, read the current branch transcript in the same script that requested it.

To search user messages without matching the search command itself, filter by role:

```js
const { path } = await tools.history()
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482")))' ${JSON.stringify(path)}`
})
```

The transcript includes text and structured tool records, not original screenshots or private reasoning blocks. Each row has an `id`, `timestamp` and `role`. Match `toolCall` and `toolResult` rows by `callId`, since calls can finish out of order. A `compaction` row records the method (`native` or `text`) and `tokensBefore`, without the summary or checkpoint contents.

## Session

`session()` reports the active model, elapsed time, context usage, compactions and estimated costs. Press Ctrl+O in Pi’s terminal to see usage by period.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id`, `thinking` |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt`, `sinceUserInputSeconds` |
| `context` | `autoCompaction` (boolean) and token counts: `used`, `window`, `remaining`, `threshold`, `reserve` |
| `compactions` | Current branch `count` and `last`, with `timestamp` and `tokensBefore` when available |
| `usage` | `lastInference`, `sinceInput`, `session` |

`sessionDurationSeconds` measures elapsed wall time, including idle time. Unavailable values are `null`. Pi may not have a fresh context estimate immediately after compaction.

### Usage and cost

| Period | Scope |
| --- | --- |
| Last reply | The latest individual model response on this branch (`lastInference`), which may be one step in a longer turn. |
| Since input | Work on this branch since the last message with the user role, including user-role messages from extensions. |
| Session | The entire session file, including other branches. |

Totals include input, output, cache reads, cache writes and estimated cost in USD. **Since input** and **Session** separate direct usage from subagent usage when recorded.

- **Direct** includes the main agent’s calls, reported tool usage, summaries and compactions. Explicit model and tool usage from [JavaScript jobs](jobs.md#javascript-and-mcp) also counts here.
- **Agents** includes subagents launched directly or from jobs. Each subagent reports its own usage at the end of each run, including failed, cancelled and timed-out runs. Resumes add only new usage. See [agent usage settings](agents.md#usage-and-cost).

Pi records usage when work finishes. For inactive branches, Pi keeps those records in memory until you return to the branch. Closing or reloading Pi first discards the pending records. An abrupt exit can also leave local totals incomplete. Neither affects the provider’s bill.

A dash indicates missing data. Zero means Pi recorded no cost. Estimates may differ from the provider’s bill.

### Compaction

Automatic compaction normally starts when context usage reaches the window size minus the reserve. With automatic compaction disabled, `context.threshold` is `null`.

Use `/compact` to compact manually. Only the user can supply summary instructions:

```text
/compact Preserve the build commands and unresolved errors.
```

The model can request compaction with `compact()`. It must call the tool alone, outside Code Mode. Pi compacts at the end of the turn and lets the model continue once, even if compaction failed. Pi may not continue automatically if you cancel, send another message or switch sessions or branches.

## Checkpoints

The Checkpoints extension uses the provider’s native compaction format when available. It applies to automatic compaction, `/compact` and `compact()`. Custom instructions on `/compact` always request a text summary.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | ChatGPT sign-in (`openai`) or Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Claude Code provider (`claude-code`) with signed compaction support, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). |

An OpenAI checkpoint contains encrypted conversation state. The extension also keeps recent user prompts from the compacted portion as plain text. Pi summaries, notices and agent mail go into the compaction request but are not saved as prompts.

The installed Claude Code provider handles signing. If it lacks signed compaction support, Pi uses text summaries.

### Switching models

Keep Checkpoints enabled when reopening a session that uses an encrypted OpenAI checkpoint. Without the extension, Pi may see only a placeholder instead of the earlier conversation.

If the next model can’t read the checkpoint and no text summary is available, Pi makes a separate request to the original model for one. That request requires access to the original provider, API, base URL and model. If it fails, Pi stops the chat or compaction and shows the provider’s error when available.

If a provider rejects a checkpoint, Pi can retry the failed request once with a saved text summary. Without a readable summary, Pi stops the request. Use `/tree` to resume from a point before the compaction.

## Store

Pi’s Code Mode saves values across scripts on the same branch with `store(key, value)` and retrieves them with `load(key)`. Values survive compaction and resume.

The Store extension adds `await tools.store_keys()` inside Code Mode. It returns an array of `{ key, chars }` without loading the values into context. `chars` adds the JavaScript string lengths of the key and its JSON-encoded value, not bytes or tokens. The listing excludes changes made in the current script.
