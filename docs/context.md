# Context and history

## System

System changes the instructions Pi sends with each new request from the user. It also applies when an extension starts a run, for example after a background job finishes. See the [side-by-side comparison](../README.md#system).

Pi still supplies the model with the same tool definitions. System describes the capabilities available at the start of the run. If another extension changes the active tools during a run, Pi updates the tool definitions immediately. System refreshes its description at the start of the next run. If you install System alone, you get the introduction and Pi documentation index without references to missing Bitter Pi tools.

System keeps project instructions, skills, the model name, the working directory and instructions from other extensions. It also keeps constraints such as exact edit matches and the lifetime of a History export. In Code Mode’s `only` mode, Pi lists tools available through scripts in its own Code Mode section.

- `SYSTEM.md` and `--system-prompt` replace the default prompt. System leaves these alone.
- `APPEND_SYSTEM.md` and `--append-system-prompt` add instructions to the prompt, including when System is active.
- To keep the other extensions but return to Pi’s original prompt, disable `extensions/system.ts` in `pi config` and run `/reload`. If you list extensions individually, add or remove that path in the [package entry](../README.md#installing-individual-extensions).

System doesn’t poll Session, start subagents or change when Pi compacts automatically.

## History

History gives the model access to the full conversation on the current branch, including messages, tool arguments and results from before compaction. For other sessions or projects, see [Archive](archive.md). For a subagent’s conversation, see [Agents](agents.md#results-and-evidence).

`history({})` returns a path and row count. The file is read-only JSONL, oldest entry first. Each tool call and its result share a `callId`, so you can match them even when calls finish out of order.

A row with `role: "compaction"` marks a completed compaction, whether triggered by Pi, a user or the model. It includes the entry ID, timestamp, method (`native` or `text`) and `tokensBefore`. The export omits the summary and provider checkpoint data. The same format applies to [agent transcripts](agents.md#results-and-evidence) and individual Pi sessions from [Archive](archive.md).

The path expires at the end of the run. In Code Mode it expires when the script ends, so open the file in the same script. Here’s how to find the first three rows that mention a ticket:

```js
const { path } = await tools.history({})
return await tools.bash({ command: 'grep -m 3 -F BUG-482 ' + JSON.stringify(path) })
```

## Checkpoints

For native compaction, choose a supported model and the Pi provider that matches how you sign in:

| Provider | API key | Subscription |
| --- | --- | --- |
| OpenAI | Responses API (`openai`) | Sign in with ChatGPT (`openai`) or use Codex (`openai-codex`). |
| Anthropic | Messages API (`anthropic`) | Use your Claude subscription through Claude Code (`claude-code`). |

For Claude Code, install a Pi provider that supports signed compaction, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code). Without that support, Pi uses its usual text summary. The Anthropic API works directly in Pi.

Automatic compaction, `/compact` and the model’s `compact({})` tool use the native format when available. Run `/compact <instructions>` to request a text summary instead.

When switching models after an encrypted OpenAI checkpoint, keep the original provider, API, base URL and model available. Pi may need them to produce a text summary. If a provider rejects a checkpoint, Pi can retry once with saved text. Without a readable summary, Pi stops. You can resume from before the compaction.

## Session

The model can call `session({})` directly or from Code Mode to check the current model, reasoning effort, time, remaining context and estimated costs. The result also includes the number of compactions on this branch and details of the most recent one.

Context usage can be unknown immediately after compaction. When automatic compaction is enabled, Pi triggers it once usage exceeds the threshold shown by `session`.

### Reading the usage totals

| Field | What it covers |
| --- | --- |
| `lastInference` | The most recent assistant response on this branch. |
| `sinceInput` | Work on this branch since the last user-role message, including one sent by an extension. |
| `session` | The entire session file, including branches you’ve left. |

Direct usage includes recorded tool and model calls from [JavaScript jobs](jobs.md#javascript-and-mcp). Pi reports subagent charges separately, including agents launched by jobs. It records a subagent’s charge when the run finishes, even if it started before your latest message. Missing values appear as `null`. A recorded cost of zero doesn’t tell you whether your provider billed you.

### Requesting compaction

The model can call `compact({})` to end its current turn and ask Pi to compact. It must call the tool on its own, outside Code Mode. Only users can supply [summary instructions](#checkpoints).

Pi resumes once after success or failure, unless you cancel or start another turn. The continuation doesn’t count as user input.

## Store

In Code Mode, `await tools.store_keys({})` lists committed keys on this branch and the character count of each value.
