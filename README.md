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

### Conversation history

`history_file({})` returns a read-only JSONL file of the current branch, oldest first. It includes recent and compacted messages, tool arguments and results. The path lasts until the agent run ends, or the script ends in Code Mode. No index or extra model call.

**Upgrading from 0.2:** update the existing package and restart Pi. Resume sessions normally. No conversion or recompaction is needed. `history_file` replaces `recall`. Update tool lists and SDK exclusions to the new name (`--exclude-tools history_file` or `excludeTools: ["history_file"]`).

History reads Pi’s saved text, not request-time redactions. Arguments and output can contain sensitive data. Hidden reasoning, private metadata, context-edited entries and other branches are omitted. One private temporary file may be cached for two minutes; a crash can leave it behind.

### Checkpoints

Codex and OpenAI replay recent text prompts alongside the encrypted checkpoint. With a short `keepRecentTokens` tail, replay can use up to twice that budget. The extra allowance never takes replay above 20,000 estimated tokens or 10% of the context window. Set `keepRecentTokens` to zero to disable prompt replay.

The first turn on a different model (or a text-only compaction) asks the original model for a summary and saves it on this branch. If that model is unavailable, retry when access returns. Claude checkpoints already include text. Anthropic can't use message threads with a checkpoint. After one rejected request, Pi turns them off for that session until it restarts, so each later request sends the whole conversation.

When Pi shows “Summarizing native checkpoint…”, your message is already in the conversation. Escape cancels the handoff but doesn’t restore the message to the editor.

Background requests use quota even if discarded. Exports show a placeholder for encrypted history until a text summary is needed.
