# Context and usage

When Pi condenses a long conversation, you can still ask the agent to check exactly what you said or what a command printed. **Compaction** makes room in the model’s context window by summarizing older messages. It doesn’t erase those messages from the session.

- [History](#history): look up a message or tool result on this branch.
- [Session](#session): check remaining space, elapsed time and costs, or [request compaction](#compaction).
- [Checkpoints](#checkpoints): use OpenAI’s or Anthropic’s own format for older messages and [switch models](#switching-models) afterward.
- [Store](#store): find values saved by earlier Code Mode scripts without loading them all.

## History

`history()` exports the branch selected in `/tree`, including messages, tool calls and results from before compaction. For example, to find what you asked about BUG-482, the agent can run this in [Code Mode](setup.md#enabling-code-mode) with Bash and `jq`. Filtering by role avoids matching the search command itself.

```js
const { path } = await tools.history()
const file = path.replaceAll("'", "'\\''")
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482")))' '${file}'`
})
```

**Which conversation can the agent read?**

- `history()` follows the current branch. It omits entries explicitly discarded or replaced by a context edit on that branch. Use [Archive](archive.md) to search across sessions.
- With [Agents](agents.md#results-and-transcripts), `history({ id })` opens the transcript of a subagent the caller launched. Supervising another agent’s workers doesn’t grant access to their transcripts.
- A non-isolated subagent can use `history({ id: "parent" })` if its parent [shared a snapshot at launch](agents.md#instructions-and-conversation-access). The snapshot doesn’t include later messages. Sharing is off by default.
- For saved sessions, `PI_SESSION_FILE` in Pi’s Bash tool points to the raw session file. Unlike the transcript, it includes all branches and checkpoint data.

**Read the file during the same run.** Each form returns `{ path, count }`. The file is read-only JSONL, one JSON object per line, oldest first. `count` is the number of rows at export time. Direct calls and Code Mode’s `tools.history()` share the current branch’s file. A later call can append rows or replace the file.

Paths survive automatic retries but expire when the run ends. Changing the session tree or closing the session also expires the current branch’s path. Private cached files can remain briefly, or longer after an abrupt exit.

### Reading the transcript

Each row has an `id`, `timestamp` and `role`. The transcript includes message text and visible extension messages, not original screenshots or private reasoning blocks.

| To check | Look for |
| --- | --- |
| What a tool did | Match `toolCall` arguments to `toolResult` text and error status by `callId`. Calls can finish out of order. |
| Where a reply stopped | An incomplete reply has `stopReason` and, when available, `errorMessage`. Pi omits discarded retries. |
| Whether more Bash output exists | A `bashExecution` row can include `fullOutputPath` or `fullOutputError`. |
| What Pi summarized | `branchSummary` includes the branch summary. `compaction` records the method (`native` or `text`) and `tokensBefore`, not the summary or checkpoint contents. |

**Calls inside another tool.** When Pi records nested calls, for example in Code Mode, the outer `toolResult` includes `nestedCalls`. It shows recorded arguments, **not nested results**. Computed arguments can contain values the script never printed. Archive omits this record.

Each entry in `nestedCalls.calls` has `id`, `name` and `status` (`ok`, `error` or `unfinished`), plus arguments, `durationMs` and shortened error text when recorded. `complete: false` means Pi dropped calls, omitted arguments (`argumentsBytes` gives their size) or saw calls still running.

## Session

To check how much room is left before automatic compaction, compare `context.used` with `context.threshold` in `session()`. `context.remaining` counts space all the way to the window limit, including the reserve. In Pi’s terminal, press **Ctrl+O** on the result to see usage by period.

### What the model sees after each turn

A turn is one model response and any tools it calls. Before the model answers again, Session adds a reading to its input:

```text
[Pi] ctx 180k/272k • tools +18k/2m18s • running 2 jobs, 3 agents (+1 queued) • 01:55:24 UTC
```

- **`ctx`**: about 180,000 tokens used in a 272,000-token window, including the latest response and tool results. `?` means unknown.
- **`tools`**: results added about 18,000 tokens. The whole batch took 2 minutes and 18 seconds, even if calls ran concurrently. For Code Mode only the output returned to the model counts. Turns without tools omit this field.
- **`running`**: two jobs and three other agents were active on this branch at turn end. One more agent was waiting to start. A subagent never counts itself. Finished work and undelivered notices don’t count. This field disappears when nothing is active or queued.
- **UTC**: when the turn ended, not when the next request started.

The reading doesn’t trigger a request, change tool output or appear in chat or History. Pi keeps readings in the model’s input for cache reuse until compaction. It sends them as user-role text labeled `[Pi]`, not as instructions from you. GitHub Copilot uses the last message’s role to identify who initiated a request. Session therefore omits readings on Copilot and on virtual models when Copilot is available.

### Usage and cost

`session()` reports input and output tokens, cache reads and writes, and estimated USD cost for three periods:

| Period | What counts |
| --- | --- |
| Last reply (`lastInference`) | One model response on this branch. Answering your request can take several responses. |
| Since input (`sinceInput`) | Work on this branch since the last user-role message, including one recorded by an extension. |
| Session (`session`) | The entire session file, including other branches. |

**Since input** and **Session** separate two kinds of usage:

- **Direct** includes the agent’s calls, reported tool usage, summaries and compactions. Explicit model and tool usage from [JavaScript jobs](jobs.md#javascript-and-mcp) also counts here.
- **Agents** includes subagents launched directly or from jobs. When [usage reporting](agents.md#usage-and-cost) is enabled, each subagent reports at the end of each run, even on failure or cancellation. Resumes add only new usage.

**Why totals can be low.** Pi records usage when work finishes. Agents and Jobs hold records for inactive branches in memory until you return to the branch. Closing or reloading Pi first loses those records. Totals can also miss charges after an abrupt exit, when usage arrives after cancellation, when Pi doesn’t record a failed or cancelled text summary, or when a native compaction request finishes after you leave its branch or close its session.

In the terminal, a dash means missing data. A cost of zero means Pi recorded no charge.

### Session fields

Unavailable values are `null`. Pi may not have a fresh context estimate immediately after compaction.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id`, `thinking` (reasoning effort) |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds` (including idle time), `lastUserInputAt`, `sinceUserInputSeconds` |
| `context` | `autoCompaction` (boolean) and token counts: `used`, `window`, `remaining`, `threshold`, `reserve`, `keepRecentTokens` |
| `compactions` | Current branch `count` and `last`, with `timestamp` and `tokensBefore` when available |
| `usage` | `lastInference`, `sinceInput`, `session` |

### Compaction

**To make room now**, use `/compact`. Only you can supply instructions for the summary. For example:

```text
/compact Preserve the build commands and unresolved errors.
```

**Automatic compaction** starts when usage goes **above** the window size minus the reserve. If you disable it, `context.threshold` is `null`. Pi aims to keep `context.keepRecentTokens` of recent messages verbatim in addition to the summary or checkpoint. The actual count varies because Pi preserves message boundaries and keeps calls with their results.

**The model** can request compaction at the end of a run with `compact()`. It must call the tool directly, outside Code Mode, as the only tool in its reply. Pi normally resumes the model once with the outcome, even if compaction failed.

- If input is already queued, Pi may deliver it first. Pi then compacts when the run finishes unless it already tried at the automatic threshold. It doesn’t ask for a second answer just to announce the outcome.
- Pi delivers steering and follow-ups queued during the summary when the model resumes. A follow-up added through the SDK during compaction may arrive only after a separate continuation reply.
- Cancellation, new input, switching sessions or branches, or an extension refusing compaction can prevent the model from resuming. If an extension refuses, the last message can be a tool result. In that case `pi -p` exits successfully without printing a final answer.

#### Resuming in an SDK application

Set `commandContextActions.waitForIdle` to `() => session.waitForIdle()`. Avoid submitting input from `agent_settled` while a continuation is pending. `session.abort()` stops an active run but doesn’t clear deferred commands. It can’t cancel a queued continuation while Pi is idle between runs.

A late steer or follow-up can cancel the continuation and stay queued until the next prompt. With several prompts waiting, some can remain queued after the model answers. If a replacement prompt fails before starting a turn after a second compaction, Pi may skip the deferred command and leave the original prompt waiting.

## Checkpoints

With Checkpoints enabled, `/compact` without instructions asks a supported provider to condense older messages in its own format. Pi calls the result a *native checkpoint*. The extension also works at the automatic threshold and when the model calls `compact()`. **For a text summary instead**, give `/compact` instructions. Pi also uses text for retries after a context overflow or truncated response.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | ChatGPT sign-in (`openai`) or Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Claude Code provider (`claude-code`) with signed compaction support, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). |

### What stays in context

The recent conversation can start with your message. For example, if you send two corrections between file reads, Pi can keep both verbatim, including attached images, when they and everything after them fit within `keepRecentTokens`.

**OpenAI** returns encrypted conversation state. With `keepRecentTokens` above zero, Checkpoints also saves recent user prompts from the condensed portion as plain text, up to a token limit. It stops at the most recent prompt containing an image, excluding that prompt and all older ones. Pi includes summaries, notices and messages between agents in the compaction request but doesn’t save them as prompts. Keep Checkpoints enabled to [reopen the session or switch models](#switching-models).

**Claude:** Checkpoints ends the portion sent for compaction with user input or a tool result. If your message follows an assistant reply that won’t fit, Pi may have to summarize your message too. The installed Claude Code provider handles signing. Without signed compaction support, Pi uses text summaries.

### If compaction fails

If the provider returns an ordinary answer, times out or reports a recoverable error such as overload, Checkpoints asks Pi for a text summary instead. Interactive Pi shows the provider’s reason when available. This fallback runs once per compaction. It doesn’t repeat your task or rerun tools. Checkpoints won’t start a fallback for HTTP 401 or 402.

**Extra requests can cost money**, even after a timeout. Pi may summarize the history and part of a long turn separately, and normal retry settings apply. To summarize an earlier encrypted checkpoint, Pi first reuses saved text or requests a readable copy. If it can’t recover the earlier conversation, Pi won’t summarize a placeholder.

The Claude Code provider may say “Pi stopped so further requests are not charged.” **This is not a spending limit.** Pi can still try a text summary or deliver queued instructions in chat. Both can incur charges. Set spending limits with your provider.

**If conversion fails temporarily**, Pi can keep working with the previous encrypted checkpoint at the automatic threshold or after `compact()`. The checkpoint must still work on the same model and branch, with space left in the window. Timeouts, overload and short rate limits can qualify. HTTP 429 alone isn’t enough: it can mean exhausted quota. A quota error can trigger a paid text fallback but doesn’t count as temporary if conversion also fails.

When Pi continues, it tells the model once why compaction failed and that the earlier context is unchanged. The notice goes in the next request or the existing `compact()` continuation, without an extra turn. If automatic compaction is on, the notice explains when Pi will try again: it skips further threshold attempts for that checkpoint until the run ends or the window fills. A new `compact()` gets its own attempt.

### Switching models

**Keep Checkpoints enabled when reopening a session with an encrypted OpenAI checkpoint.** Otherwise Pi may see only a placeholder for the earlier conversation.

Switching models during a summary lets the original model finish it. Pi uses your selection for the next turn. **Esc** cancels the summary. Switching sessions or branches discards it.

If the new model can’t read the checkpoint, Pi uses a saved text summary when available. Otherwise, before preparing the next chat request, Pi asks the original provider for a summary using the original API, base URL and requested model ID. That request includes the checkpoint and saved prompts, **not your new message**. It can cost money even if another extension later blocks the chat request.

- **If conversion fails**, Pi stops the chat or compaction. Interactive Pi shows the provider’s error when available. A parent agent gets the reason a worker couldn’t resume, even if a smaller context window triggered compaction before the worker’s turn.
- **If the provider specifically rejects a checkpoint**, Pi can retry the failed request once with a saved text summary. It won’t retry this way if the error could refer to other encrypted content. Without a readable summary, Pi records the rejection and won’t resend the checkpoint on that branch. In `/tree`, select the last good reply before the rejection to keep work done since compaction. If the provider rejects it again, select a message from before compaction.

### Integration limits

- **Model identity.** When Checkpoints detects that a configured fallback model answered a native compaction request, it discards the result. With a previous signed checkpoint, Pi can still summarize the saved text. It never uses a signature or encrypted block as summary text. For OpenAI and Codex, Pi’s Responses adapters don’t set `responseModel`. Checkpoints can’t distinguish an alias resolving to a specific version from a provider switching models. It may save or reuse a checkpoint or cache its text summary even when the response reports a different model ID.
- **Content filters.** Checkpoints builds requests from the saved branch. Filtering an outgoing chat request alone doesn’t remove content from compaction or replay.
- **Extension hooks.** If you only observe `session_before_compact`, return nothing. Pi keeps the last returned object unless a handler cancels. Even `{ cancel: false }` can replace an earlier result and leave the text summarizer with a placeholder.
- **Hidden tools.** Checkpoints learns which declarations Pi hides when a prompt starts. Manual compaction before the first prompt after reopening can include tools normally hidden from chat, such as Code Mode tools. If a signed checkpoint records tool changes, Claude Code chat requests use its readable summary. Pi filters hidden tools after context hooks run, and the Claude Code payload doesn’t list the final declarations. Later compactions can still reuse the signed checkpoint.
- **Codex WebSockets.** Keep the same endpoint throughout a session. Pi reuses connections by session and account, not endpoint. Switching endpoints can reuse the previous connection. Cancelling a request doesn’t guarantee it wasn’t sent.

## Store

To see what earlier [Code Mode](setup.md#enabling-code-mode) scripts saved on this branch without loading the values into context, use the Store extension:

```js
return await tools.store_keys()
```

Code Mode gets the full array of `{ key, chars }`. `chars` adds the JavaScript string lengths of the key and its JSON-encoded value. It doesn’t measure bytes or tokens.

Pi’s `store(key, value)` saves a value across scripts, compaction and resume. `load(key)` reads it. `store(key, undefined)` deletes the key but doesn’t erase earlier records from the session file.

**Why a new key may not appear yet:** the listing shows committed values on the branch at call time. Writes commit when the script succeeds. `load(key)` sees the script’s initial snapshot plus its own changes.

If Pi makes `store_keys` available as a direct tool, it returns the same rows as JSON text up to 50 KiB. Larger listings return a `path` to the complete JSONL file, a row `count` and a preview if it fits. The file survives automatic retries and expires when the run ends.
