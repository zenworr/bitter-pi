# Offline Pi benchmarks

From the checkout, run `npm ci --ignore-scripts` with Node 24, then `npm run check` for types, tests and [offline evaluations](../evals/README.md). `npm run bench` compares Pi with and without all seven extensions. Live model requests are opt-in and not part of these benchmarks.

## Scale tests

**[Results](results/0.8.0.jsonl) · 2026-12-17 · [63cef9a](https://github.com/zenworr/bitter-pi/tree/63cef9a36759b0ebe5b490bbbf95f0a4d59b9f7a)** (0.8.0 runtime). Linux, Intel Core i7-9700T (8 vCPUs), 12 GiB RAM, Node 24.22.3, Pi 1.10.0. We ran the workloads one at a time. Scripted replies isolate local work from model quality, network latency and provider rate limits. The JSONL includes all nine runs, with benchmark names added, checkout paths made relative and History fixture sizes included on each row.

```sh
node benchmarks/turns.mjs
node benchmarks/delegate.mjs
node benchmarks/delegate.mjs --scale

# Large test: use a disk-backed temporary directory, not a RAM disk.
# Allow at least 14 GB of free disk and 10 GiB of available memory.
mkdir -p ./bench-tmp
TMPDIR="$PWD/bench-tmp" node benchmarks/turns.mjs --scale
rmdir ./bench-tmp
```

**256 concurrent agents.** The [delegation runner](delegate.mjs) loads Agents alone and sets `maxConcurrent: 256` only in its temporary profile. Each child has its own Pi session, prompt and saved transcript. A barrier withholds every response until all 256 requests arrive. Merely queuing 256 tasks cannot pass. It checks unique IDs and files, replies, saved tokens and the parent’s usage entries. The first batch took 971 ms; the median of five more was 713 ms. This is wall time from calling the tool through completion, excluding extension load and the subsequent verification. Each child gets one short answer. There is no terminal rendering or live inference.

**Large session.** The [fixture](scale.mjs) writes a real 5.86 GB JSONL file for each profile: 180,000 four-message exchanges with mostly 31,232-byte synthetic tool payloads and a compaction entry every 200 exchanges. This exceeds 10× a 554 MB, 71,149-line reference session by both bytes and rows. No private transcript content is used. Each process reopens the file with Pi, starting with a summary and eight retained exchanges. The cuts are prewritten; this does not time 900 calls to a compaction provider.

| Local work | Stock Pi | All seven |
| --- | ---: | ---: |
| Fresh startup, empty transform cache | 21 ms | 664 ms |
| Text turn, fresh session | 1.46 ms | 3.99 ms |
| Text turn, 1,024 exchanges | 3.95 ms | 7.41 ms |
| Reopen and bind, 720,900 entries | 11.38 s | 12.38 s |
| Text turn on that branch | 1.65 s | 1.71 s |
| Code Mode turn on that branch | 2.65 s | 2.66 s |
| Peak process RSS, large run | 6.98 GiB | 6.74 GiB |

Startup and peak memory are single samples, stock Pi first. Both can vary with filesystem caching and memory pressure. Turn times are medians of seven warm samples. The suite performed no extra Pi projections or entry copies on these turns. Its tool declarations added 11,941 bytes of JSON, not tokens. The [idle checks](#idle-turns) describe the counters and warning threshold.

After the turns, the suite’s `session` call took 557 ms. The first `history` call wrote 720,048 rows (5.71 GB) in 14.7 s and the runner checked the first pre-compaction message. A second call at the same leaf reused the file in under 1 ms. Neither call measures searching the resulting file. The temporary home, session and export are removed after the run. The large fixture is opt-in, not part of CI.

## Source layout

Pi loads TypeScript entry points directly. Archive’s standalone export, its worker and the shared transcript projection use Node ESM (`.mjs`). Jobs and presentation helpers use synchronous CommonJS (`.cjs`) to avoid a startup transform. Both are checked by TypeScript with `checkJs`. For loader changes, test a [helper-only update and reload](../test/reload/update.test.mjs) and compare cold startup **plus first use**.

## Diagnose an actual run

`node benchmarks/session.mjs /path/to/session.jsonl --since 2026-01-01T00:00:00Z` streams one explicitly selected Pi file. Omit `--since` for the whole file, including other branches. Output is local JSON: recorded top-level and nested durations, error counts, returned text size, and the five slowest timed scripts with their longest nested call. No tool arguments, outputs or error strings. Timestamps and entry IDs are local metadata; keep the report private.

A successful script can include deliberate nonzero exits. Durations overlap, so don't sum them. No provider or pre-dispatch time is inferred. Character counts measure text, not tokens or the full content read by a script.

## History and search

Run `node benchmarks/history.mjs` and `node benchmarks/history.mjs 24000 4096 3 mixed` with ripgrep installed. Both use 24,000 entries. The second mixes Unicode, quotes and line breaks into the tool output. These are median Code Mode call times over three runs, including one exact-match search with `rg`, not the whole turn.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 285 ms | 84 ms |
| Mixed (100 MB) | 512 ms | 86 ms |

## Session snapshots

| Entries | Median `session` call | Pi context query alone | Output bytes |
| ---: | ---: | ---: | ---: |
| 10 | 0.16 ms | 0.02 ms | 747 |
| 1,000 | 0.59 ms | 0.33 ms | 922 |
| 32,000 | 18.70 ms | 14.65 ms | 946 |
| 100,000 | 51.28 ms | 42.63 ms | 934 |
| 1,000,000 | 974.27 ms | 905.85 ms | 940 |

Run `node --expose-gc benchmarks/session-info.mjs` for in-memory 10, 1k, 32k, 100k and 1M-entry workloads (the largest can take several seconds and substantial memory). Or pass `--file /path/to/selected.jsonl` to load a physical session into memory without writing it. This is an offline local test using a faux model and isolated settings. No model requests are made. Keep real-session results private. The benchmark reports counts, sizes and timing rather than any transcript content.

`firstMs` times the first tool call after SDK setup. `medianMs` includes context estimates, historical accounting and serialization. Each iteration alternates order with a bare Pi `getContextUsage()` control (`piContextMs`). The tool output must stay under 2 KiB for these fixtures. Heap deltas after the first call and after forced GC are indicative, **not** peak allocation or leak measurements. No timing thresholds are enforced.

## Delegation

Warm medians: **2.69 ms** for one new child, **1.80 ms** to resume one and **9.66 ms** for a batch of four. The 1-, 10- and 100-response runs each produced one parent charge. Neither the default nor the 256-agent run had any usage mismatches.

For the default workloads, run `node benchmarks/delegate.mjs` or pass a trusted Agents entry file as its one argument. Use the same script for both revisions. It exercises the real Agent tool against a faux provider in a temporary project, in a separate process with filesystem permissions and no provider credentials or network requests. Each of 12 rounds launches one child, resumes its session, then launches four more concurrently. All four must reach the provider before any can finish. The benchmark checks identities, replies and usage against saved child messages and parent charges, without relying on extension events.

Two untimed checks run for either entry in the default workload. An 11-call batch holds replies until ten calls reach the provider and checks that the eleventh arrives only after a parent charge is recorded. `calls` and `children` include this batch. The separate `metering` pass runs 1-, 10- and 100-response invocations, verifies one parent charge per invocation and reports serialized parent entry sizes.

Timings are milliseconds per operation (per entire batch for concurrent). The first round is reported separately from the warm medians. `loadMs` times SDK resource loading; `loadPlusFirstMs` adds the first launch so moving startup work to first use is visible. `sync` ends after dispatch returns promises; `firstFaux` and `toFaux` measure first and last arrival at the provider. `tail` includes receipt of replies and finalization. Compare alternating runs on the same host; the numbers measure local overhead, not remote model latency.

## Terminal views

With 500 entries, opening and rendering `/agents` took a median of 0.27 ms and `/jobs` took 0.11 ms. Restoring and drawing 2,400 tool cards took 39.35 ms; redrawing the cached cards took 0.76 ms.

Run `node --experimental-transform-types --expose-gc benchmarks/visual.mjs` with Node 24. This uses synthetic data, Pi’s actual tool execution component, and in-memory UI callbacks, not terminal I/O. It measures 2,400 historical cards, 500-entry menus, repeated navigation and resizing, a mixed activity panel with 200 live entries, and output following. Follow samples use the real output ring and decoder. A busy second with 100 changing frames is limited to four reads, and unchanged frames must not read output. These timings compare CPU work per sample, not refresh latency: the inspector follows existing frames (typically once a second during idle activity). Menu open timings omit the first dynamic import. Heap deltas after closing menus are noisy even with forced GC. Compare alternating runs on the same host; use the cold-start and Jobs latency benchmarks alongside it.

## Jobs latency

The 95th percentile delay beyond the requested 5 ms timer was 1.28 ms idle, 1.25 ms during the output test and 1.28 ms with 32 sleeping jobs. This measures timer delay, not job completion time.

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
