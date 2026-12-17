# Offline Pi benchmarks

## Diagnose an actual run

`node benchmarks/session.mjs /path/to/session.jsonl --since 2026-01-01T00:00:00Z` streams one explicitly selected Pi file. Omit `--since` for the whole file, including other branches. Output is local JSON: recorded top-level and nested durations, error counts, returned text size, and the five slowest timed scripts with their longest nested call. No tool arguments, outputs or error strings. Timestamps and entry IDs are local metadata; keep the report private.

A successful script can include deliberate nonzero exits. Durations overlap, so don't sum them. No provider or pre-dispatch time is inferred. Character counts measure text, not tokens or the full content read by a script.

## Session snapshots

Run `node --expose-gc benchmarks/session-info.mjs` for in-memory 10, 1k, 32k, 100k and 1M-entry workloads (the largest can take several seconds and substantial memory). Or pass `--file /path/to/selected.jsonl` to load a physical session into memory without writing it. This is an offline local test using a faux model and isolated settings. No model requests are made. Keep real-session results private. The benchmark reports counts, sizes and timing rather than any transcript content.

`firstMs` times the first tool call after SDK setup. `medianMs` includes context estimates, historical accounting and serialization. Each iteration alternates order with a bare Pi `getContextUsage()` control (`piContextMs`). The tool output must stay under 2 KiB for these fixtures. Heap deltas after the first call and after forced GC are indicative, **not** peak allocation or leak measurements. No timing thresholds are enforced.

## Delegation

Run `node benchmarks/delegate.mjs` or pass a trusted Agents entry file as its one argument. Use the same script for both revisions. It exercises the real Agent tool against a faux provider in a temporary project, in a separate process with filesystem permissions and no provider credentials or network requests. Each of 12 rounds launches one child, resumes its session, then launches four more concurrently. All four must reach the provider before any can finish. The benchmark checks identities, replies and usage against saved child messages and parent charges, without relying on extension events.

Two untimed checks run for either entry. An 11-call batch holds replies until ten calls reach the provider and checks that the eleventh arrives only after a parent charge is recorded. `calls` and `children` include this batch. The separate `metering` pass runs 1-, 10- and 100-response invocations, verifies one parent charge per invocation and reports serialized parent entry sizes.

Timings are milliseconds per operation (per entire batch for concurrent). The first round is reported separately from the warm medians. `loadMs` times SDK resource loading; `loadPlusFirstMs` adds the first launch so moving startup work to first use is visible. `sync` ends after dispatch returns promises; `firstFaux` and `toFaux` measure first and last arrival at the provider. `tail` includes receipt of replies and finalization. Compare alternating runs on the same host; the numbers measure local overhead, not remote model latency.

## Terminal views

Run `node --experimental-transform-types --expose-gc benchmarks/visual.mjs` with Node 24. This uses synthetic data, Pi’s actual tool execution component, and in-memory UI callbacks, not terminal I/O. It measures 2,400 historical cards, 500-entry menus, repeated navigation and resizing, a mixed activity panel with 200 live entries, and output following. Follow samples use the real output ring and decoder. A busy second with 100 changing frames is limited to four reads, and unchanged frames must not read output. These timings compare CPU work per sample, not refresh latency: the inspector follows existing frames (typically once a second during idle activity). Menu open timings omit the first dynamic import. Heap deltas after closing menus are noisy even with forced GC. Compare alternating runs on the same host; use the cold-start and Jobs latency benchmarks alongside it.

## Jobs latency

Run `node benchmarks/jobs/latency.mjs` on a POSIX host. It measures idle overhead, a 64 MiB local output stream, and 32 concurrent sleeping jobs with exit wakes enabled. The benchmark reports startup time, status events, CPU, RSS change and event-loop delay over a 2.5-second sample. CPU measurements include the benchmark’s own 5 ms event-loop probe.

## Idle turns

From the checkout with dev dependencies installed (Node 24+, Pi 1.10.0):

```sh
npm run bench
# Replace the suite with one or more trusted extension entry files, in order:
node benchmarks/turns.mjs ../other/src/index.ts ./extensions/store.ts
```

CI runs the default suite alongside the tests. Use `npm run --silent bench` for JSON Lines only. Each run compares core with the suite entries or the supplied baseline. Each profile/size starts a separate process with an empty temporary home, project and transform cache. The SDK binds TUI extension hooks without rendering a terminal. No profile discovery, personal settings, credentials or live provider are needed. Node permissions limit file access and block subprocesses; the runner also blocks fetch and socket connects. This is not a sandbox for untrusted extensions. Package entries should be at the package root or one directory below it; standalone files get read access to the file itself.

- **fresh** starts empty. **long** reopens 1,024 synthetic four-message exchanges plus a compaction retaining eight exchanges (4,097 entries, 33 visible messages).
- **startup** is a single cold measurement in ms: loader setup and reload, session open, SDK session creation and extension binding. It excludes process start, SDK imports, model setup and fixture construction.
- **text** is one faux response with no tool call. **code** is a fixed `return 6 * 7` Code Mode call followed by a faux response. No generated scripts, agents or jobs run. Both profiles enable Code Mode. Each session alternates the order of the two prompts. `firstMs` records the first of each kind; other turn fields are medians of the next seven. `ms` covers `session.prompt()` through settlement; `toolMs` is the included tool execution interval.
- **declared** lists first-request tool names. `bytes` measures their complete declarations as UTF-8 JSON, not tokens or total prompt size. Compare against the paired core run: SDK descriptions can include installation paths. `indirect` lists callable tools not declared directly.
- **projections** counts main session manager projections; `previews` counts projections on other managers, including Pi's temporary boundary previews. `projectionMs` includes both. `branches`, `copies` and `lookups` count main manager calls to `getBranch`, `getEntries` and `getEntry`.

The runner checks extension loading, fixture shape, faux request counts, replies and tool results. The default suite also checks key tool exposure and every individual sample, including warm-ups: no extra projections or entry copies over core, no preview projections, at most eight lookups, and no extra branch reads except one each at startup and on the first text prompt. Custom baselines report the same metrics without suite-specific gates. The default suite reports `extraDeclarationBytes` over core and warns on stderr above 11 KiB. This is a review signal, not a hard limit. Check for accidental duplication before considering wording changes. Preserve clear explanations of defaults, side effects and limitations. Timings are descriptive, not pass/fail thresholds.
