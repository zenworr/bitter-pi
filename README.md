# pi-native-compaction

Keep working through long [Pi](https://pi.dev) sessions. Codex, OpenAI Responses, Anthropic and Claude Code can prepare a checkpoint in the background. Pi decides when to use it. Switch models and the conversation continues from a text summary.

## Install

Use Pi 1.10 or later. Remove any other compaction extension first.

```sh
pi install git:github.com/zenworr/pi-native-compaction@main
```

For native Claude Code checkpoints, use [this provider fork](https://github.com/zenworr/pi-claude-code) **instead of** the upstream provider. Other providers use Pi's regular summaries.

## Use

Restart Pi and keep chatting. No configuration needed. Ask the agent to use `recall` to find earlier messages or tool output on the current branch. Use `/compact` to compact now, or `/compact <instructions>` for a plain text summary.

Codex and OpenAI replay recent text prompts alongside the encrypted checkpoint. With a short `keepRecentTokens` tail, replay can use up to twice that budget. The extra allowance never takes replay above 20,000 estimated tokens or 10% of the context window. Set `keepRecentTokens` to zero to disable prompt replay.

The first turn on a different model (or a text-only compaction) asks the original model for a summary and saves it on this branch. If that model is unavailable, retry when access returns. Claude checkpoints already include text. Anthropic can't use message threads with a checkpoint. After one rejected request, Pi turns them off for that session until it restarts, so each later request sends the whole conversation.

With [Pi's prompt preparation patch](https://github.com/zenworr/pi/tree/feat/prompt-preparation), your message stays queued during a model switch. Alt+Up edits it without restarting the summary. Escape cancels and restores the draft. Stock Pi shows the handoff indicator without queuing the first message.

Background requests use quota even if discarded. Raw checkpoint readers (such as exports) see a recall note for encrypted history. Compaction and recall read saved history, so request-only redaction filters do not protect it.
