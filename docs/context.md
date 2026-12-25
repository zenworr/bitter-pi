# Context and usage

Pi stores the conversation in a session file. The model sees only the messages in its current context window. When the window fills, Pi condenses earlier messages to make room. This is called *compaction*.

[History](#history) exports the conversation transcript. [Session](#session) reports usage and lets the model request compaction. [Checkpoints](#checkpoints) adds provider-native compaction. [Store](#store) lists the keys and sizes of saved [Code Mode](setup.md#enabling-code-mode) values.

## History

`history()` exports the branch selected in `/tree`, including messages, tool calls and results from before compaction. It omits entries explicitly discarded or replaced by a context edit on that branch. Use [Archive](archive.md) to search across sessions.

For saved sessions, `PI_SESSION_FILE` in Pi’s Bash tool points to the raw session file. Unlike the transcript, it includes all branches and checkpoint data.

With [Agents](agents.md#results-and-transcripts), `history({ id })` retrieves a subagent’s transcript. A non-isolated subagent can use `history({ id: "parent" })` for a snapshot shared at launch.

All forms return `{ path, count }`. `path` points to a read-only JSONL file in chronological order. `count` is the number of rows. Calling `history()` directly again may append to or replace the file; the previous count covers only the earlier rows. Paths expire when the run ends, after any automatic retries. Changing the session tree or closing the session also expires the current branch’s export. When a Code Mode script calls `tools.history()` for the current branch, that path expires at script end. Private cached files may remain briefly, or longer after an abrupt exit.

To search user messages without matching the search command itself, filter by role:

```js
const { path } = await tools.history()
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482")))' ${JSON.stringify(path)}`
})
```

The transcript includes text and structured tool records, not original screenshots or private reasoning blocks. Each row has an `id`, `timestamp` and `role`. Match `toolCall` and `toolResult` rows by `callId`, since calls can finish out of order. A `compaction` row records the method (`native` or `text`) and `tokensBefore`, without the summary or checkpoint contents.

A `branchSummary` row contains the branch summary. Interrupted or failed replies include `stopReason` and, when available, `errorMessage`. Discarded retry attempts are omitted. Bash rows can include `fullOutputPath` or `fullOutputError`.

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

Pi records usage when work finishes. For inactive branches, Agents and Jobs hold their usage in memory until you return to the branch. Closing or reloading Pi first discards the pending records. Totals can also be incomplete after an abrupt exit, when Pi does not record usage for a failed or cancelled text summary, or when a native request finishes after you leave its branch or close its session.

A dash indicates missing data. Zero means Pi recorded no cost.

### Compaction

Automatic compaction normally starts when context usage reaches the window size minus the reserve. With automatic compaction disabled, `context.threshold` is `null`.

Use `/compact` to compact manually. Only the user can supply summary instructions:

```text
/compact Preserve the build commands and unresolved errors.
```

The model can request compaction with `compact()`. It must call the tool alone, outside Code Mode. Pi normally lets the model continue once after compaction, even if the summary failed. Steering and follow-up messages queued during the summary are delivered when the model resumes. Cancellation, a new prompt, a completed session or branch switch, or an extension refusing the compaction can prevent continuation. If an extension refuses, Pi 1.11 can exit print mode successfully without a final answer.

For SDK hosts, bind `commandContextActions.waitForIdle` to the session. Avoid submitting input from `agent_settled` while a continuation is pending. In Pi 1.11, `session.abort()` can’t cancel a queued continuation while Pi is idle between runs. A late steer or follow-up can cancel the continuation and stay queued until the next prompt. If several prompts are waiting, some can remain queued after the model answers. If a replacement prompt fails before starting a turn after a second compaction, Pi may skip the deferred command and leave the original prompt waiting.

## Checkpoints

The Checkpoints extension uses the provider’s native compaction format when available. It applies at the automatic threshold, on `/compact` and on `compact()`. Custom instructions and retries after a context overflow or truncated response use text summaries instead. An encrypted checkpoint may require a separate request for readable text first.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | ChatGPT sign-in (`openai`) or Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Claude Code provider (`claude-code`) with signed compaction support, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). |

An OpenAI checkpoint contains encrypted conversation state. The extension also keeps recent user prompts from the compacted portion as plain text. It stops at the most recent prompt containing an image, excluding that prompt and all older ones. Pi summaries, notices and messages between agents go into the compaction request but are not saved as prompts.

If the provider returns an ordinary answer or reports a recoverable error such as overload or a timeout, Checkpoints asks Pi to summarize in text instead. In interactive sessions, the warning includes the provider’s reason when available. This fallback runs once per compaction. It doesn’t repeat the user’s task or run tools again. To request text directly, use `/compact` with instructions.

The extra requests can cost money, even if the native request timed out. Pi may summarize the history and part of a long turn separately, and its normal retry settings apply. For an earlier encrypted checkpoint, Checkpoints first reuses saved text or requests a readable summary.

If the request for readable text fails with a temporary provider or network error, Pi can keep working with the previous encrypted checkpoint. It must still be usable on the same model and branch, with room left in the context window. This applies at the automatic threshold and when the model calls `compact()`. The model can resume with a failure notice, without paying for the same attempt again. Pi skips further automatic threshold attempts for that checkpoint until the run ends or the window fills up. A new `compact()` request gets its own attempt.

A native error such as HTTP 429 or a quota error reported as HTTP 503 can still trigger paid text fallback, even when it rules out continuing after a failed handoff.

Checkpoints stops the compaction if you cancel or change the session, branch or model during the native request or the request for a readable summary. It also stops on a Claude Code billing alert or an HTTP 401 or 402 status reported by the provider. If an earlier checkpoint can’t be recovered, Pi stops rather than summarize a placeholder.

If a configured fallback model answers a native compaction request, Checkpoints discards its result. With a previous signed checkpoint, Pi can still summarize the saved text. It never uses the signature or encrypted block as a text summary.

The installed Claude Code provider handles signing. If it lacks signed compaction support, Pi uses text summaries. If a signed checkpoint records tool changes, Claude Code chat requests use its readable summary because Pi 1.11 can’t confirm which tools the final request declares. Later compactions can still reuse the signed checkpoint.

### Switching models

Keep Checkpoints enabled when reopening a session that uses an encrypted OpenAI checkpoint. Without the extension, Pi may see only a placeholder instead of the earlier conversation.

If the next model can’t read the checkpoint and no text summary is available, Pi requests one using the original provider, API, base URL and requested model ID. If it fails, Pi stops the chat or compaction. In interactive sessions, Checkpoints shows the provider’s error when available.

For OpenAI and Codex, the requested model ID doesn’t verify which model answered. Pi 1.11 can’t reliably distinguish an alias resolving to a specific version from a provider switching models. Checkpoints may save and replay a checkpoint or cache its text summary even when the response reports a different model ID.

When a provider specifically rejects a checkpoint, Pi can retry the failed request once with a saved text summary. It won’t do this if the rejection could refer to other encrypted content in the request. Without a readable summary, Pi stops the request. Use `/tree` to resume from a point before the compaction.

### Integration limits

Checkpoints builds compaction requests from the saved branch. Filters that only change an outgoing chat request do not remove that content from compaction or replay. Extensions that only observe `session_before_compact` should return nothing: in Pi 1.11, even `{ cancel: false }` can replace an earlier result and leave the text summarizer with a placeholder.

In Pi 1.11, a manual compaction before the first prompt after reopening may include declarations for tools normally hidden from chat, such as tools used through Code Mode.

With Pi 1.11, keep the same Codex WebSocket endpoint throughout a session. Switching endpoints can reuse the previous connection, and cancelling a request does not guarantee it wasn’t sent.

## Store

Pi’s Code Mode saves values across scripts on the same branch with `store(key, value)` and retrieves them with `load(key)`. Values survive compaction and resume.

The Store extension adds `await tools.store_keys()` inside Code Mode. It returns an array of `{ key, chars }` without loading the values into context. `chars` adds the JavaScript string lengths of the key and its JSON-encoded value, not bytes or tokens.

The listing reflects the branch at call time. In contrast, `load(key)` sees the script’s initial snapshot plus its own changes. Writes commit when the script succeeds. Deleting a key with `store(key, undefined)` doesn’t erase earlier records from the session file. If Pi activates `store_keys` directly, it returns the same rows as JSON text.
