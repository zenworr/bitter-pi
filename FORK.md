# zenworr/pi-subagents

This fork tracks [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) on the `pi-package` branch. The npm package is upstream.

```bash
pi install git:github.com/zenworr/pi-subagents@pi-package
```

## Delegation

- `Agent` starts or resumes by ID or handle. Compact prompts describe capabilities and model choices. Explicit provider/model IDs never switch providers; ambiguous shorthand fails.
- Pin a model or [allow a choice](README.md#model-resolution) with `model: [provider/id, provider/other]`. The first entry is the default.
- Set turn limits in the agent file (`max_turns`) or `/agents → Settings`, not in `Agent`. Calls can set `max_minutes`.
- `get_subagent_result` lists agents or reads one or more results. Wait for `"any"` or `"all"`. A timeout ends the wait, not the work.
- `steer_subagent` redirects a run. `stop_subagent` cancels it and its children and returns partial output. All four control tools return structured data in Code Mode.

## History

`subagent_history_file({ agent_id })` replaces `verbose`. With `inherit_context: true`, a child can call `parent_history_file({})` for the parent branch at delegation. Isolated agents receive active conversation text instead. [History files](README.md#history-files) are temporary, read-only JSONL.

Pi still saves top-level sessions by default. Extra `.output` transcripts are opt-in: set `outputTranscript: true` in `subagents.json` or `output_transcript: true` on an agent.

## Maintenance

Pi loads the bundled `dist/index.js`. After changing `src/`, run `npm ci` and `npm run build` and include the rebuilt JavaScript. CI checks the build and tests upstream merges. Keep fork notes here; `CHANGELOG.md` tracks upstream.
