# Use Bitter Pi in a Node application

Add Bitter Pi tools to an existing Pi `AgentSession` by passing extension factories to its resource loader. Your application chooses the model, tools and data for each conversation. Pi runs the conversation. Bitter Pi manages the agents and jobs it starts. You don’t need a terminal, subprocess or second agent loop.

Start with [one tool](#one-conversation-no-coding-tools), [add workers and background jobs](#agents-and-jobs) or [connect an archive, browser or desktop](#other-extensions). For the Pi CLI, [install the npm package with `pi install`](../README.md#pi-cli).

## Install

Use Node.js 24 or later and the latest stable Pi release. In your application directory, install Bitter Pi alongside the Pi SDK. Keep all Pi packages on the same release:

```sh
npm install bitter-pi \
  @earendil-works/pi-coding-agent@latest @earendil-works/pi-ai@latest \
  @earendil-works/pi-agent-core@latest @earendil-works/pi-tui@latest typebox@1.3.27
```

Bitter Pi includes JavaScript and types and uses your application’s copy of Pi.

**To test a source revision**, run these commands from a pinned Bitter Pi checkout:

```sh
npm ci --ignore-scripts
mkdir -p artifacts
npm run pack:release -- --pack-destination artifacts
```

Replace `bitter-pi` in the install command with the path to the resulting `.tgz`. For terminal use, [extract and install that tarball](setup.md#installing-from-a-checkout). Don’t use plain `npm pack` or install the Git checkout as a Node dependency: Node won’t load the TypeScript entries from `node_modules`.

## One conversation, no coding tools

Call `ask` with a prompt, an empty private directory, a model and a configured Pi `ModelRuntime`. It returns the text of one complete reply. The model can check its context and usage with [`session`](context.md), but can’t read files or run commands.

The example checks the active model and tools before sending the prompt. **Tool selection doesn’t disable extension hooks.** Session still adds context and timing information after each turn. Leave an extension out of `extensionFactories` if you don’t want its hooks.

```ts
import { createAgentSessionRuntime, createAgentSessionFromServices, DefaultResourceLoader,
  SessionManager, SettingsManager, type ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai'
import sessionTools from 'bitter-pi/session'

export async function ask(input: string, dir: string, model: Model<any>, modelRuntime: ModelRuntime) {
  const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager }) => {
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false },
    }, { projectTrusted: false })
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, extensionFactories: [sessionTools],
      noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
      systemPrompt: '[Pi] shows estimated context used/window, tool tokens and elapsed time, and UTC.',
      appendSystemPrompt: [],
    })
    await resourceLoader.reload()
    const { errors } = resourceLoader.getExtensions()
    if (errors.length) throw Error(errors.map(e => e.error).join('\n'))
    const services = { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] }
    const result = await createAgentSessionFromServices({ services, sessionManager, model,
      tools: ['session'], excludeTools: ['mcp__*', '*_mcp_resource*'] })
    return { ...result, services, diagnostics: [] }
  }, { cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) })
  try {
    const s = runtime.session
    const errors: string[] = []
    await s.bindExtensions({ onError: e => errors.push(e.error) })
    if (errors.length) throw Error(errors.join('\n'))
    if (s.getActiveToolNames().join() !== 'session' ||
        s.model?.id !== model.id || s.model.provider !== model.provider) throw Error('Unexpected setup')
    await s.prompt(input, { expandPromptTemplates: false })
    const last = s.messages.at(-1)
    if (errors.length) throw Error(errors.join('\n'))
    if (last?.role !== 'assistant' || last.stopReason !== 'stop') throw Error('Incomplete reply')
    return last.content.filter(b => b.type === 'text').map(b => b.text).join('')
  } finally { await runtime.dispose() }
}
```

For a longer conversation, bind once and send prompts one at a time on that session. Run independent conversations concurrently in separate sessions. Dispose the shared model runtime after the last session that uses it closes.

### Give the model access to result files

[History](context.md#history), [Archive](archive.md) and [`processes`](coordination.md#processes) return paths and counts. To check a tool result in a transcript or search past conversations, the model needs a reader that can open those files before they expire. Loading the extension alone doesn’t grant read access. You can provide Bash, a reader limited to the exported files, or just let the model use the metadata.

Use a dedicated home, cache and temporary directory for the service. [Job logs](jobs.md#tool-reference) and exports can live under `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi`, outside `agentDir`. Pi can inspect directories under `HOME` even with skills off. Keep unrelated provider keys out of the environment: Pi can discover them even with an in-memory credential store. Directory settings choose where files go. They don’t isolate processes.

## Agents and Jobs

This example lets the main conversation delegate to a `worker` and run JavaScript jobs. The team shares four agent slots with no depth limit. Neither the main conversation nor its workers get local file or shell tools.

In `ask` above, call `const options = delegation(agentDir, modelRuntime)` before creating the loader. Use `extensionFactories: options.extensionFactories` instead of `[sessionTools]`. In `createAgentSessionFromServices`, replace `tools` and `excludeTools` with `...options.selection`. Update the active-tool check to match your selection.

```ts
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createAgents, type ExecutionInputs } from 'bitter-pi/agents'
import { createJobCodemode, createJobs } from 'bitter-pi/jobs'
import store from 'bitter-pi/store'

export function delegation(agentDir: string, modelRuntime: ModelRuntime) {
  const childExtensions = [createJobCodemode({ models: false }), store]
  const inputs: ExecutionInputs = {
    agentDir, modelRuntime, childExtensions,
    profiles: new Map([['worker', { name: 'worker', description: 'General worker',
      prompt: 'Complete the delegated task and report the result.' }]]),
    settings: { maxConcurrent: 4, maxSubagentDepth: null, rememberAgents: false,
      reportUsage: false },
    builtins: () => [], excludeTools: ['mcp__*', '*_mcp_resource*'],
  }
  return {
    // DefaultResourceLoader options
    extensionFactories: [...childExtensions, createAgents(inputs), createJobs(inputs)],
    // createAgentSessionFromServices options for the root only
    selection: { noTools: 'builtin' as const, tools: ['+codemode'],
      excludeTools: [...inputs.excludeTools, 'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'] },
  }
}
```

You can load either extension independently. When using both, pass the same `ExecutionInputs` to both factories. Register `createAgents` and `createJobs` only in the main session (the **root**). Use fresh inputs for each root. To change permissions, create a new root rather than editing a live configuration.

### Choose what workers can use

- **Built-in tools:** Supply implementations in `builtins(cwd)`, for example `cwd => [createReadToolDefinition(cwd)]` from Pi. Configure the root separately. A worker inherits the caller’s built-ins unless its [profile](agents.md#tools-and-delegation) names a selection. Naming a tool doesn’t bypass Pi’s visibility rules or activate an opt-in tool. If the application hasn’t supplied a requested implementation, setup fails rather than falling back to local files. To rule out a tool for all descendants, use `inputs.excludeTools`. Leaving it off the root’s selection isn’t enough.
- **Skills:** SDK agents don’t load personal skills. Supply Pi `Skill` descriptors in `inputs.skills`. For example, call `loadSkills({ cwd, agentDir, skillPaths: [file], includeDefaults: false })`, check the diagnostics and pass the returned skills. Bitter Pi copies the descriptors, not the files. Pi advertises eligible skills to workers with `read` or `bash` selected. Make sure that implementation can read the named paths. Configure the root’s skills separately.
- **Isolation:** Isolated workers and profiles with `skills: false` receive no skill list. `extensions: false` alone doesn’t disable skills. Hiding a skill doesn’t remove instructions already shared or restrict what a tool can read.
- **Extensions:** Give `childExtensions` factories that can run independently in each worker or job. Don’t reuse a parent’s connection or session callbacks. Open connections in `session_start` and release them in `session_shutdown`. If a factory fails to load, none of the factories may get a shutdown event. Wait for successful startup before requesting a turn or compaction.

### Choose what scripts can use

Use `+codemode` to add scripting to the existing selection. Selecting only `codemode` can remove the tools the script needs. A JavaScript job starts with the caller’s callable tools at launch, with an exception for [MCP servers still connecting](#mcp-servers-that-are-still-connecting). It runs in its own session without the caller’s conversation. [Code Mode workers](jobs.md#code-mode-workers) are shared across the Node process.

`createJobCodemode` passes Pi’s `models` option to jobs (default `true`). In the example, `models: false` removes the Code Mode `models` API from both the caller and its jobs. It doesn’t block delegation or other tools. With Pi’s plain `createCodemodeExtension` or another driver that doesn’t declare this setting to Bitter Pi, SDK jobs don’t get the API even if the caller has it.

### Settings and messages

Agents use the application’s Pi settings for model requests, including retries, compaction, images and Code Mode. JavaScript jobs use the image and Code Mode settings but don’t retry or compact their scripted turn. The optional Agents display settings default to `widgetMode: 'off'`, `showModel: false` and `showCost: false`. Capture stderr for warnings such as a failure to record usage.

Neither factory reads terminal profile files or opens a session inbox socket. Agents and jobs can use `send` within the conversation tree. Your application controls outside messages. The SDK doesn’t provide a separate way to take over nested agents.

### Jobs alone and local Bash

To run [Bash jobs](jobs.md#bash-input) without Agents or Code Mode, pass `JobInputs` to `createJobs` from `bitter-pi/jobs`. You don’t need profiles or a model runtime for this factory. **Setting `localBash`, even to `{}`, lets anyone with `job_run` execute local commands** without Pi’s `bash` tool. It isn’t a sandbox.

```ts
import { createJobs } from 'bitter-pi/jobs'

export function shellJobs(agentDir: string) {
  return createJobs({
    agentDir, builtins: () => [], childExtensions: [], excludeTools: [],
    settings: { maxConcurrent: 4 }, localBash: { PATH: '/usr/bin:/bin' },
  })
}
```

Bash runs in the caller’s working directory with the environment supplied at registration, not a copy of the host environment. It starts with `--noprofile --norc` so personal startup files don’t change `PATH`. Jobs stream output to their logs and report the process exit status. To send input later with `send`, start the job with `stdin: true`.

`maxConcurrent` contributes to Code Mode worker capacity. **It doesn’t limit the number of jobs.** Omit `localBash` to allow only JavaScript jobs. Then `job_run` requires Code Mode. Scripts can still call any other shell tool you supply.

### MCP servers that are still connecting

**Selecting only `mcp__lab__view` at the root can still leave `mcp__lab__echo` callable in a job.** If the job starts before Pi knows the tool names, it gets the pending server name and can connect separately. Agents also register their own factories independently of the root’s tool list.

To allow only `view`, configure the server in the child factory with `exposure: 'hidden'` and `toolExposure: { view: 'direct' }`. Set exclusions in `inputs.excludeTools` as well as on the root. Listing and reading MCP resources are separate operations. Check permission again before the transport sends a request.

## Other extensions

| Import | What to supply |
| --- | --- |
| `createArchive` from `bitter-pi/archive` | [Explicit sources and a private persistent cache](archive.md#embedded-archive). For example, `createArchive({ pi: sessionsDir, flat: true, cache: archiveCache })`. Provide a way to consume the result file before the run ends. |
| `createBrowser` from `bitter-pi/browser` | `createBrowser(browserSocket)`, with the absolute path to the Browser helper’s Unix socket. |
| `createComputer` from `bitter-pi/computer` | `createComputer(computerSocket)`, with the absolute path to the Computer helper’s Unix socket. |
| Default exports from `bitter-pi/history`, `bitter-pi/store` | The current Pi session supplies the conversation and committed store keys. Store lists keys; Code Mode saves values. |
| Default exports from `bitter-pi/checkpoints`, `bitter-pi/system` | Keep Checkpoints loaded when reopening a conversation that uses it. Choose System if you want Bitter Pi’s prompt instead of writing your own. |

To verify a change in a real browser or native app, [set up the helper](setup.md#desktop-setup) and turn on access on the desktop. Use `ping` to check the connection without reading tabs or taking a screenshot. A socket path selects the helper. It doesn’t install it, grant access or give two sessions separate keyboards. The person at the desktop can turn access off.

## When does a prompt finish?

**To wait for delegates**, keep the default binding (print mode). In print and JSON modes, `session.prompt()` can still be waiting for agents after the main model has answered. Neither mode waits for detached jobs.

**To return the main answer while workers run**, replace the default binding with `await session.bindExtensions({ mode: 'rpc', onError })`. Keep the session open. Subscribe to session events for later replies: a completion notice can wake the conversation and trigger another model request. With `notify: false`, the caller can collect the result with `wait`. Your application can also observe starts and completions through [extension events](events.md).

A resolved prompt doesn’t prove that a tool succeeded. Check its result. If you enable `compact`, provide Pi’s command context actions, including `waitForIdle`, and check the continuation too.

## Interruption and shutdown

| To… | Do this |
| --- | --- |
| Interrupt the current turn | Call `await session.abort()`. Background work can continue. |
| Stop an agent or job | Call `stop` with its ID. A stop receipt doesn’t prove that cleanup finished. |
| Replace a request immediately | Start a new session and deliver only the new answer. Keep the old receipt and account for usage. Interrupting a request can’t undo a write already sent. |
| Close a conversation | Stop accepting requests, block new provider calls and side effects, then cancel and await pending startup, input and authentication work. Call `await runtime.dispose()` to interrupt active work. Await outstanding prompts separately. |

Track your application’s pending operations even when Pi appears idle: an input hook may still be waiting. A direct `session.dispose()` can skip asynchronous shutdown hooks.

**Cleanup can outlast cancellation.** If you stop a JavaScript job during extension startup, the script won’t start later. Shutdown still waits for startup to settle, even after the caller receives a cleanup error. If a hook never finishes opening a connection, cleanup isn’t guaranteed.

**Record usage and session changes before a worker finishes.** Its parent records the result and where to resume at completion. The worker can stay open for another request. Reporting usage only at `session_shutdown` can leave it out of the parent’s records. Appending session entries then can prevent a saved worker from reopening. Use shutdown to release resources.

Your application must authorize each operation when it runs, track charges and handle recovery. Session’s estimates can miss usage reported after cancellation. An in-memory Pi session doesn’t preserve operations across restarts.
