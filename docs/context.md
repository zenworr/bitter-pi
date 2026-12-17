# Context and history

When you save a session, Pi keeps the conversation on disk. The model sees only the part Pi sends with each request. When a conversation gets long, Pi compacts older messages so there’s room to keep working. You can still look up the originals.

## History

History gives the model access to the full conversation on the current branch, including messages, tool arguments and results from before compaction. For other sessions or projects, see [Archive](archive.md). For a subagent’s conversation, see [Agents](agents.md#results-and-evidence).

`history({})` returns a path and row count. The file is read-only JSONL, oldest entry first. Each tool call and its result share a `callId`, so you can match them even when calls finish out of order.

The path expires at the end of the run. In Code Mode it expires when the script ends, so open the file in the same script. Here’s how to find the first three rows that mention a ticket:

```js
const { path } = await tools.history({})
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

## Checkpoints

Checkpoints changes how Pi compacts a conversation. On supported OpenAI, Codex and Anthropic models, it uses the provider’s native compaction format. Claude Code needs a [provider that supports signed compaction](https://github.com/zenworr/pi-claude-code).

Pi still decides when to compact automatically. You can run `/compact` yourself or use `/compact <instructions>` to request a text summary. Native compaction requests use provider quota and run only when Pi compacts.

An encrypted checkpoint may be readable only by the original model. If you switch models, Pi may need to ask the original model for a text summary. Keep access to the same provider, API, base URL and model. If a provider rejects a checkpoint, Pi can retry once with saved text. Without a readable summary, Pi stops. You can return to a point before that compaction.

## Session

The model can call `session({})` directly or from Code Mode to check the current model, reasoning effort, time, remaining context and estimated costs. The result also includes the number of compactions on this branch and details of the most recent one.

Context usage can be unknown immediately after compaction. When automatic compaction is enabled, Pi triggers it once usage exceeds the threshold shown by `session`.

### Reading the usage totals

| Field | What it covers |
| --- | --- |
| `lastInference` | The most recent assistant response on this branch. |
| `sinceInput` | Work on this branch since the last user-role message, including one sent by an extension. |
| `session` | The entire session file, including branches you’ve left. |

Pi reports direct usage separately from recorded subagent charges. It records a subagent’s charge when the run finishes, even if it started before your latest message. Missing values appear as `null`. A recorded cost of zero doesn’t tell you whether your provider billed you.

### Requesting compaction

The model can call `compact({})` to end its current turn and ask Pi to compact. It must call the tool on its own, outside Code Mode. With Checkpoints installed, passing `instructions` requests a text summary.

Whether compaction succeeds or fails, Pi resumes the model once. Cancelling or starting a new turn supersedes that continuation. The internal `/bitter-session-continue` command checks for intervening work and delivers the result as a custom message, so it doesn’t count as user input. The command does nothing unless a continuation is pending.

## Store

If you use Pi’s Code Mode (`pi --tools +codemode`), `await tools.store_keys({})` lists the keys saved on this branch and the character count of each value. It returns only committed keys. Use `load(key)` to read a value.
