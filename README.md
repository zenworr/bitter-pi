# pi-global-memory

Local conversation history across Pi, Codex, Claude Code and OpenCode. No model calls, embeddings, uploads or daemon.

```sh
pi install git:github.com/zenworr/pi-global-memory@main
```

Restart Pi (1.10+, Node 24+). Remove any old memory extension separately.

- `global_history_file({})` returns a read-only JSONL file of user and assistant text, grouped by session in recorded order. Rows include `session`, `source`, `timestamp`, `role` and `text`.
- `global_history_file({session})` includes the selected local session’s tool calls and results.

Paths expire at run end. The private prose cache lives in `~/.cache/pi-global-memory`. Excerpts sent to a model reach its provider.

User messages can include instructions and sensitive file contents. If sharing, export only `local.jsonl`, not the combined view.

Optional `~/.config/pi-global-memory/exclude.json`: `{"sessions":["pi:ID"],"labels":["private"]}`. Labels match Pi session names and OpenCode titles.
