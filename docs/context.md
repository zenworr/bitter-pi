# Context and history

## History

`history({})` returns the path and row count of a read-only JSONL transcript for the current branch, oldest first. Compaction changes the model’s working context, not the underlying record. The transcript includes earlier user and assistant messages, tool arguments and results. Match `toolCall` to `toolResult` by `callId`.

The path expires at the end of the run. In Code Mode it expires at the end of the script, so read the file in the same script. For example, to find the first three transcript rows mentioning a ticket:

```js
const { path } = await tools.history({})
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

For history across projects, see [Archive](archive.md). To inspect a delegated task, see [Agents](agents.md#results-and-evidence).

## Checkpoints

Pi decides when to compact. `/compact` requests it now; `/compact <instructions>` requests a text summary. Supported OpenAI, Codex and Anthropic models can use native checkpoints. **Native requests run only when Pi compacts.**

Switching away from an encrypted checkpoint can require a text handoff from the original provider, API, base URL and model. Keep that route available. A rejected checkpoint can retry once with existing text. Without a usable handoff, Pi stops rather than reconstructing earlier history.

Claude Code requires a [provider supporting signed compaction](https://github.com/zenworr/pi-claude-code).

## Session

- `session({})` reads the current model, effort, time, context, compaction count and last compaction, plus recorded usage. Call directly or in Code Mode. Context usage may be unknown after compaction. Automatic compaction triggers **above** the threshold, not at it.
- `compact({})` requests Pi's normal compaction. Call it alone, directly, not inside Code Mode. Optional `instructions` select text summarization with Checkpoints. Pi resumes once on success or failure, not after cancellation or if a new turn supersedes the request. An internal command (`/bitter-session-continue`) checks for intervening work before delivering the result as a custom message, not user input. It does nothing without a pending continuation.

`lastInference` is the latest assistant response on this branch. `sinceInput` starts after its last user-role message (including extension-generated user input). `session` includes abandoned branches. Usage totals separate direct charges from any recorded subagent charges. They reflect available records, not subscription billing: zero recorded cost doesn't imply free inference. Timestamps on delegated charges reflect completion time. Unavailable values are null.

## Store

In Code Mode (`pi --tools +codemode`), `await tools.store_keys({})` lists committed keys and character counts on this branch. Use Pi's `load(key)` to read a value.
