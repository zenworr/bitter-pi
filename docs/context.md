# Context and usage

To make room in the model’s context window, Pi can **compact** the conversation. A summary or checkpoint replaces older messages in the model’s input. The originals stay in the session.

Four extensions help the agent work with this:

- [History](#history) lets it look up what was actually said or printed before compaction.
- [Session](#session) shows it how much context, time and money it has used, and lets it request compaction.
- [Checkpoints](#checkpoints) compacts through the model provider’s own API where possible.
- [Store](#store) lists the names and sizes of values that earlier Code Mode scripts saved, without loading them.

## History

`history()` exports the current conversation branch to a file, including tool calls and results from before compaction. The agent can then search it with whatever tools it has. For example, to find what you said about BUG-482, using [Code Mode](setup.md#enabling-code-mode), Bash and `jq`:

```js
const { path } = await tools.history()
const file = path.replaceAll("'", "'\\''")
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482")))' '${file}'`
})
```

Filtering by role keeps the search from finding itself.

### Which conversations it can read

| Call | What it exports |
| --- | --- |
| `history()` | The branch selected in `/tree`. Leaves out entries that a context edit on that branch discarded or replaced. |
| `history({ id })` | The transcript of a [subagent](agents.md#results-and-transcripts) the caller started. Temporarily supervising another agent’s workers doesn’t give access to theirs. |
| `history({ id: "parent" })` | For a non-isolated subagent, the parent’s conversation as of launch, if the parent [chose to share it](agents.md#instructions-and-conversation-access). Off by default. |

If you return to a branch where a subagent completed its task, its saved transcript ends at that run, even if you later resumed it elsewhere. Reading the earlier transcript doesn’t mean you can [resume from it](agents.md#what-you-can-resume).

After an interruption, `history({ id })` can show work the subagent saved even if the parent never recorded an outcome. Only the original parent can recover that progress, not a fork. The outcome can still be **unknown**.

To search other sessions, use [Archive](archive.md). In the Pi CLI, `PI_SESSION_FILE` in Pi’s Bash tool also points to the raw file of a saved session. Unlike History, it includes every branch and the checkpoint data.

### Reading the transcript

Each call returns `{ path, count }`. The file is read-only JSONL: one JSON object per line, oldest first. `count` is the number of rows at export time.

**Read the file during the same run.** It survives automatic retries but expires when the run ends. A later call can append to the file or replace it. Changing the session tree or closing the session also expires the current branch’s path. Copies can remain briefly in Pi’s private cache, or longer after an abrupt exit.

Each row has an `id`, `timestamp` and `role`. The transcript includes message text and visible extension messages, but not the original screenshots or private reasoning.

| To check | Look for |
| --- | --- |
| What a tool did | Match `toolCall` arguments to `toolResult` text and error status by `callId`. Calls can finish out of order. |
| Where a reply stopped | An incomplete reply has `stopReason` and, when available, `errorMessage`. Pi omits discarded retries. |
| Whether more Bash output exists | A `bashExecution` row can include `fullOutputPath` or `fullOutputError`. |
| What Pi summarized | `branchSummary` includes the branch summary. `compaction` records the method (`native` or `text`) and `tokensBefore`, not the summary or checkpoint contents. |

**Calls inside another tool**, such as those a Code Mode script makes, appear under `nestedCalls` in the outer `toolResult` when Pi recorded them. Each entry in `nestedCalls.calls` has `id`, `name` and `status` (`ok`, `error` or `unfinished`), plus arguments, `durationMs` and shortened error text when available.

You see the arguments of these calls, **not their results**. The arguments can contain values the script never printed. `complete: false` means Pi dropped calls, left out arguments (`argumentsBytes` gives their size) or saw calls still running. Archive doesn’t include any of this.

## Session

Session gives the agent a sense of its own time and resources. It adds a short reading after each turn, and two tools: `session()` for details and [`compact()`](#compaction) to make room.

### What the model sees after each turn

A turn is one model response and any tools it calls. Before the model answers again, it gets a line like this:

```text
[Pi] ctx 180k/272k • tools +18k/2m18s • running 2 jobs, 3 agents (+1 queued) • 01:55:24 UTC
```

- **`ctx`**: about 180,000 tokens used in a 272,000-token window, including the latest response and tool results. `?` means unknown.
- **`tools`**: the results added about 18,000 tokens, and the whole batch took 2 minutes and 18 seconds. For Code Mode, only output returned to the model counts. Missing if no tools ran.
- **`running`**: two jobs and three other agents were active on this branch when the turn ended, and one agent was waiting to start. Finished work and undelivered notices don’t count. Missing if nothing is active.
- **UTC**: when the turn ended, not when the next request started.

You won’t see these readings in the chat or in History, and they don’t trigger extra requests. Pi keeps them in the model’s input until compaction so the prompt cache stays valid. They’re sent as user-role text labeled `[Pi]`, not as instructions from you.

GitHub Copilot uses the role of the last message to decide who started a request, so Session leaves readings out on Copilot, and on virtual models when Copilot is available.

### Usage and cost

`session()` reports context, time, tokens and estimated cost in US dollars. In the Pi CLI, press **Ctrl+O** on the result to see the breakdown.

![Expanded session report with context, token usage and estimated costs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/session-expanded.png)

| Period | What counts |
| --- | --- |
| Last reply (`lastInference`) | One model response on this branch. Answering your request can take several. |
| Since input (`sinceInput`) | Work on this branch since the last user-role message, including one recorded by an extension. |
| Session (`session`) | The entire session file, including other branches. |

**Since input** and **Session** split usage in two:

- **Direct** covers the agent’s own calls, reported tool usage, summaries and compaction, plus explicit model and tool usage from [JavaScript jobs](jobs.md#javascript-and-mcp).
- **Agents** covers subagents, whether launched directly or from jobs. With [usage reporting](agents.md#settings) on, each one reports at the end of a run, even if it failed or was cancelled. Resumes add only new usage.

**Treat the totals as estimates. They can be too low.** Pi records usage when work finishes, so an abrupt exit can lose it. Records for an inactive branch stay in memory until you return to it, so closing or reloading Pi first loses those too. Totals can also miss charges that arrive after a cancellation, text summaries that failed or were cancelled, and a native compaction request that finishes after you’ve left its branch or closed its session.

A dash means Pi has no data. A cost of zero means it recorded no charge.

### Session fields

Unavailable values are `null`. For example, Pi may not have a fresh context estimate right after compaction.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id`, `thinking` (reasoning effort) |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds` (including idle time), `lastUserInputAt`, `sinceUserInputSeconds` |
| `context` | `autoCompaction` (boolean) and token counts: `used`, `window`, `remaining`, `threshold`, `reserve`, `keepRecentTokens` |
| `compactions` | Current branch `count` and `last`, with `timestamp` and `tokensBefore` when available |
| `usage` | `lastInference`, `sinceInput`, `session` |

To see how much room is left before automatic compaction, compare `context.used` with `context.threshold`. `context.remaining` counts all the way to the end of the window, including the reserve.

### Compaction

Compaction can start in three ways:

- **Automatically**, when usage goes above the window size minus the reserve. If you turn this off, `context.threshold` is `null`.
- **When you run `/compact`.** You can add instructions for the summary:

  ```text
  /compact Preserve the build commands and unresolved errors.
  ```

- **When the agent calls `compact()`**, for example after finishing one part of a long task. It has to call the tool directly, outside Code Mode, as the only tool in its reply. The agent can’t supply instructions for the summary.

Pi aims to keep the most recent `context.keepRecentTokens` tokens verbatim. The actual amount varies because Pi doesn’t split messages or separate calls from their results.

After `compact()`, Pi normally resumes the agent once and tells it how the compaction went, even if it failed. A few things can change that:

- If you’ve already queued input, Pi may deliver it first and compact when the run finishes, unless it already tried at the automatic threshold. It doesn’t ask for another answer just to announce the outcome.
- Messages you send during the summary arrive when the agent resumes. A follow-up added through the Pi SDK during compaction may arrive only after a separate continuation reply.
- Cancelling, sending new input, or switching sessions or branches can prevent the resume. So can another extension that refuses the compaction. In that case the last message can be a tool result, and `pi -p` exits successfully without printing a final answer.

#### Resuming in a Pi SDK application

Set `commandContextActions.waitForIdle` to `() => session.waitForIdle()`, and avoid submitting input from `agent_settled` while a continuation is pending. `session.abort()` stops an active run but doesn’t clear deferred commands, and it can’t cancel a queued continuation while Pi is idle between runs.

A late steer or follow-up can cancel the continuation and stay queued until the next prompt. With several prompts waiting, some can remain queued after the model answers. If a replacement prompt fails before starting a turn after a second compaction, Pi may skip the deferred command and leave the original prompt waiting.

## Checkpoints

By default, Pi compacts by asking a model to write a text summary. Checkpoints uses the provider’s own compaction API instead, on models that support it. The provider may be able to preserve state that a summary of the visible conversation can’t. Pi calls the result a **native checkpoint**.

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | ChatGPT sign-in (`openai`) or Codex (`openai-codex`) |
| Anthropic | Messages API (`anthropic`) | Claude Code provider (`claude-code`) with signed compaction support, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code) |

It works for automatic compaction, `/compact` and `compact()`. Pi still writes a text summary if you give `/compact` instructions, or when it retries after a context overflow or truncated response.

**OpenAI checkpoints are encrypted.** Keep Checkpoints enabled if you want to [reopen those sessions or switch models](#switching-models).

### What stays in context

Alongside the checkpoint, Pi keeps your recent conversation. If you sent two corrections between file reads, for example, both stay verbatim, with any attached images, as long as they and everything after them fit within `keepRecentTokens`.

**With OpenAI**, when `keepRecentTokens` is above zero, Checkpoints also saves recent prompts of yours from the compacted part as plain text, up to a token limit. It stops at the most recent prompt with an image, leaving out that one and everything older. Summaries, notices and messages between agents go into the compaction request but aren’t saved as prompts.

**With Claude**, the compacted part has to end with user input or a tool result. If your message follows an assistant reply that’s too long to keep, Pi may have to compact your message too. The installed Claude Code provider signs the checkpoint. If it doesn’t support signed compaction, Pi writes a text summary.

### If compaction fails

If the provider returns an ordinary answer, times out or reports a recoverable error such as overload, Checkpoints asks Pi for a text summary instead. It does this once per compaction, without repeating your task or its tools. It doesn’t for HTTP 401 or 402. The Pi CLI shows the provider’s reason when there is one.

**These extra requests can cost money**, even after a timeout. Pi may summarize the history and part of a long turn separately, and normal retry settings apply. The Claude Code provider may say “Pi stopped so further requests are not charged.” **That isn’t a spending limit.** Pi can still try a text summary or deliver queued instructions. Set a limit with your provider.

To summarize an earlier encrypted checkpoint, Pi uses text it has already saved or asks for a readable copy. If it can’t get either, it doesn’t summarize the placeholder.

**If the problem is temporary**, Pi may be able to carry on with the previous encrypted checkpoint after automatic compaction or `compact()`. That checkpoint has to work on the same model and branch, with room left in the window. Timeouts, overload and short rate limits can qualify. HTTP 429 alone doesn’t, because it can also mean an exhausted quota. A quota error can lead to a paid text summary, but if that fails too, Pi doesn’t treat it as temporary.

Pi then tells the model once that compaction failed, why, and that its context hasn’t changed. The notice goes out with the next request or the pending `compact()` continuation, without an extra turn. Automatic compaction won’t try that checkpoint again until the run ends or the window fills. A new `compact()` gets its own attempt.

### Switching models

A different model may not be able to read a native checkpoint. When you switch, Pi uses a saved text summary if it has one. Otherwise it asks the original provider for one before your next message, using the original API, base URL and model ID. That request contains the checkpoint and saved prompts, **not your new message**. It can cost money even if another extension then blocks the chat.

**If you reopen a session with an encrypted OpenAI checkpoint and Checkpoints is off**, Pi may see only a placeholder for the earlier conversation.

If you switch models while a summary is being written, the original model finishes it and Pi uses your new choice for the next turn. **Esc** cancels the summary. Switching sessions or branches discards it.

When something goes wrong:

- **The conversion fails.** Pi stops the chat or compaction, and the Pi CLI shows the provider’s error when there is one. If this keeps a subagent from resuming, its parent gets the reason, even if a smaller context window triggered compaction before the subagent’s turn.
- **The provider rejects the checkpoint.** Pi can retry once with a saved text summary, unless the error could refer to other encrypted content. Without a summary, Pi records the rejection and won’t send the checkpoint again on that branch. In `/tree`, choose the last good reply before the rejection to keep the work done since compaction. If it’s rejected again, choose a message from before compaction.

### Integration limits

These matter mainly if you write extensions or use custom providers.

- **Model identity.** If Checkpoints detects that a configured fallback model answered a native compaction request, it discards the result. With a previous signed checkpoint, Pi can still summarize the saved text. It never uses a signature or encrypted block as summary text. For OpenAI and Codex, Pi’s Responses adapters don’t set `responseModel`, so Checkpoints can’t tell an alias that resolves to a specific version from a provider switching models. It may save or reuse a checkpoint or cache its text summary even when the response reports a different model ID.
- **Content filters.** Checkpoints builds requests from the saved branch. Filtering an outgoing chat request alone doesn’t remove content from compaction or replay.
- **Extension hooks.** If you only observe `session_before_compact`, return nothing. Pi keeps the last returned object unless a handler cancels. Even `{ cancel: false }` can replace an earlier result and leave the text summarizer with a placeholder.
- **Hidden tools.** Checkpoints learns which declarations Pi hides when a prompt starts. Manual compaction before the first prompt after reopening can include tools normally hidden from chat, such as Code Mode tools. If a signed checkpoint records tool changes, Claude Code chat requests use its readable summary. Pi filters hidden tools after context hooks run, and the Claude Code payload doesn’t list the final declarations. Later compactions can still reuse the signed checkpoint.
- **Codex WebSockets.** Keep the same endpoint throughout a session. Pi reuses connections by session and account, not endpoint, so switching endpoints can reuse the previous connection. Cancelling a request doesn’t guarantee it wasn’t sent.

## Store

In [Code Mode](setup.md#enabling-code-mode), `store(key, value)` saves a value and `load(key)` reads it back, even after compaction or a resume. But the agent has to remember the key. Store adds a way to look it up:

```js
return await tools.store_keys()
```

This returns an array of `{ key, chars }` for the current branch without loading the values. `chars` is the length of the key plus its JSON-encoded value in JavaScript characters, not bytes or tokens.

- **A value appears once the script that saved it succeeds.** Within a script, `load(key)` sees the values from when it started plus its own changes.
- **To delete a key**, use `store(key, undefined)`. Earlier records stay in the session file.
- **If Pi offers `store_keys` as a direct tool**, it returns the same rows as JSON, up to 50 KiB. Longer listings return the `path` to a JSONL file, a row `count` and a preview if it fits. The file survives automatic retries and expires when the run ends.
