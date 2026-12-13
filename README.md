# pi-native-compaction

Keep working through long [Pi](https://pi.dev) sessions. Codex, OpenAI Responses and Claude Code can prepare a checkpoint in the background. Pi decides when to use it. Switch models and the conversation continues from a text summary.

## Install

Use Pi 1.10 or later. Remove any other compaction extension first.

```sh
pi install git:github.com/zenworr/pi-native-compaction@main
```

For native Claude Code checkpoints, use [this provider fork](https://github.com/zenworr/pi-claude-code) **instead of** the upstream provider. Other providers use Pi's regular summaries.

## Use

Restart Pi and keep chatting. No configuration needed. Ask the agent to use `recall` to find earlier messages or tool output on the current branch. Use `/compact` to compact now, or `/compact <instructions>` for a plain text summary.

Background requests use quota even if discarded. OpenAI makes a second request for the text summary. Compaction and recall read saved history, so request-only redaction filters do not protect it.
