# pi-native-compaction

Keep working through long [Pi](https://pi.dev) sessions. Codex, OpenAI Responses, Anthropic and Claude Code can prepare a checkpoint in the background. Pi decides when to use it. Switch models and the conversation continues from a text summary.

## Install

Use Pi 1.10 or later. Remove any other compaction extension first.

```sh
pi install git:github.com/zenworr/pi-native-compaction@main
```

For native Claude Code checkpoints, use [this provider fork](https://github.com/zenworr/pi-claude-code) **instead of** the upstream provider. Other providers use Pi's regular summaries.

## Use

Restart Pi and keep chatting. No configuration needed. Use `/compact` to compact now, or `/compact <instructions>` for a plain text summary.

Each native checkpoint includes a reminder to check earlier work with `recall` when needed. It can search compacted messages and tool output on this branch by phrase, keywords or regex, then open a match by ID. A path filter finds recorded write and edit requests, not the current file or proof a change succeeded.

Restarting Pi restores `recall` if an earlier session recorded its removal. To exclude it, use `--exclude-tools recall` (SDK: `excludeTools: ["recall"]`).

Codex and OpenAI replay recent text prompts alongside the encrypted checkpoint. With a short `keepRecentTokens` tail, replay can use up to twice that budget. The extra allowance never takes replay above 20,000 estimated tokens or 10% of the context window. Set `keepRecentTokens` to zero to disable prompt replay.

The first turn on a different model (or a text-only compaction) asks the original model for a summary and saves it on this branch. If that model is unavailable, retry when access returns. Claude checkpoints already include text. Anthropic can't use message threads with a checkpoint. After one rejected request, Pi turns them off for that session until it restarts, so each later request sends the whole conversation.

When Pi shows “Summarizing native checkpoint…”, your message is already in the conversation. Escape cancels the handoff but doesn’t restore the message to the editor.

Background requests use quota even if discarded. Raw checkpoint readers (such as exports) see a recall note for encrypted history. Compaction and recall read saved history, so request-only redaction filters do not protect it.
