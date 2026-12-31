# Pi SDK

You can use Bitter Pi in any Node.js application built with the [Pi SDK](https://pi.dev/docs/latest/sdk). Each extension is a factory that you pass to the resource loader of a Pi `AgentSession`. Your application chooses the model, tools and data for each conversation, and Pi runs it. You don’t need a terminal, a subprocess or a second agent loop.

- [One conversation, no coding tools](#one-conversation-no-coding-tools): a complete function you can start from
- [Agents and Jobs](#agents-and-jobs): subagents and background work
- [Other extensions](#other-extensions): conversation archives, browsers and desktops
- [When a prompt finishes](#when-does-a-prompt-finish) and [shutting down](#interruption-and-shutdown): what to know before production

For the Pi CLI, [install Bitter Pi with `pi install`](../README.md#pi-cli) instead.

## Install

You need Node.js 24 or later and the latest stable Pi release. Install Bitter Pi alongside the Pi SDK, with all Pi packages on the same release:

```sh
npm install bitter-pi \
  @earendil-works/pi-coding-agent@latest @earendil-works/pi-ai@latest \
  @earendil-works/pi-agent-core@latest @earendil-works/pi-tui@latest typebox@1.3.27
```

Bitter Pi includes compiled JavaScript and types, and uses your application’s copy of Pi.

**To test a source revision**, build a tarball from a Bitter Pi checkout:

```sh
npm ci --ignore-scripts
mkdir -p artifacts
npm run pack:release -- --pack-destination artifacts
```

Then use the path to the resulting `.tgz` instead of `bitter-pi` in the install command. Plain `npm pack` and installing the Git checkout as a dependency don’t work, because Node.js won’t load TypeScript from `node_modules`.

## One conversation, no coding tools

This function sends one prompt and returns the text of the complete reply. The model can check its context and usage with [`session`](context.md#session), but it can’t read files or run commands. Pass it an empty private directory, a model and a configured Pi `ModelRuntime`.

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

It checks the active model and tools before it sends the prompt. **Choosing tools doesn’t turn off an extension’s hooks.** Here, Session still adds its reading after each turn. If you don’t want an extension’s hooks, leave it out of `extensionFactories`.

For a longer conversation, bind once and send prompts one at a time on that session. Separate conversations can run concurrently in separate sessions. Dispose the shared model runtime after the last session that uses it closes.

### Give the model access to result files

[History](context.md#history), [Archive](archive.md) and [`processes`](coordination.md#processes) return the path to a file, not its contents. Loading the extension doesn’t give the model a way to open it. You can provide Bash, or a reader limited to those files, or let the model work with the metadata alone. Files expire when the run ends.

**If your service handles several users, give it a dedicated home, cache and temporary directory.** Job logs and exports go in `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi`, outside `agentDir`. Pi can inspect directories under `HOME` even with skills off, and it can discover provider keys in the environment even with an in-memory credential store, so keep unrelated ones out. Directory settings choose where files go. They don’t isolate processes.

## Agents and Jobs

This example lets the main conversation delegate to a `worker` and run JavaScript jobs. Up to four agents run at once, and there’s no depth limit. Neither the main conversation nor its workers get local file or shell tools.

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

To use it in `ask` above:

1. Call `const options = delegation(agentDir, modelRuntime)` before you create the loader.
2. Pass `extensionFactories: options.extensionFactories` instead of `[sessionTools]`.
3. In `createAgentSessionFromServices`, replace `tools` and `excludeTools` with `...options.selection`.
4. Update the check on active tools to match.

You can load Agents or Jobs without the other. If you use both, give them the same `ExecutionInputs`. Register `createAgents` and `createJobs` only in the main session, called the **root** below, and use fresh inputs for each root. To change permissions, create a new root rather than editing a live configuration.

### Choose what workers can use

**Built-in tools.** Supply implementations in `builtins(cwd)`, for example `cwd => [createReadToolDefinition(cwd)]` from Pi, and configure the root separately. A worker inherits the caller’s built-ins unless its [profile](agents.md#tools-and-delegation) names its own.

- Naming a tool doesn’t bypass Pi’s visibility rules or activate an opt-in tool.
- If a profile names a tool you haven’t supplied, setup fails rather than falling back to local files.
- To rule out a tool for every descendant, use `inputs.excludeTools`. Leaving it off the root’s selection isn’t enough.

**Skills.** Agents in a Pi SDK application don’t load personal skills. Supply Pi `Skill` descriptors in `inputs.skills`. For example, call `loadSkills({ cwd, agentDir, skillPaths: [file], includeDefaults: false })`, check the diagnostics and pass on the skills it returns.

- Bitter Pi copies the descriptors, not the files. Pi advertises them to workers with `read` or `bash` selected, so make sure that tool can open the paths they name.
- Isolated workers and profiles with `skills: false` get no skill list. `extensions: false` alone doesn’t disable skills.
- Hiding a skill doesn’t remove instructions you’ve already shared or restrict what a tool can read.
- Configure the root’s skills separately.

**Extensions.** Put factories in `childExtensions` that can run independently in each worker or job. Don’t reuse a parent’s connection or session callbacks. Open connections in `session_start` and release them in `session_shutdown`. If a factory fails to load, none of them may get a shutdown event. Wait for successful startup before you request a turn or compaction.

### Choose what scripts can use

Use `+codemode` to add scripting to the tools you’ve already selected. Selecting only `codemode` can remove the tools a script needs.

A JavaScript job starts with the tools its caller could use at launch, with one exception for [MCP servers that are still connecting](#mcp-servers-that-are-still-connecting). It runs in its own session without the caller’s conversation. [Code Mode workers](jobs.md#code-mode-workers) are shared across the Node.js process.

`createJobCodemode` passes Pi’s `models` option on to jobs (default `true`). In the example, `models: false` removes the Code Mode `models` API from both the caller and its jobs. It doesn’t block delegation or other tools. If you use Pi’s plain `createCodemodeExtension`, or another driver that doesn’t declare this setting to Bitter Pi, jobs don’t get the API even if the caller has it.

### Settings and messages

**Pi settings.** Agents use your application’s settings for model requests, including retries, compaction, images and Code Mode. JavaScript jobs use the image and Code Mode settings but don’t retry or compact their scripted turn.

**Agents settings.** `widgetMode` defaults to `'off'`, and `showModel` and `showCost` to `false`. Warnings, such as a failure to record usage, go to stderr, so capture it.

**Profiles and messages.** Neither factory reads the Pi CLI’s profile files or opens a session socket. Agents and jobs can use `send` within the conversation tree, and your application controls messages from outside. The Pi SDK has no separate way to take over nested agents.

### Jobs alone and local Bash

To run [Bash jobs](jobs.md#bash-input) without Agents or Code Mode, use `createJobs` by itself. It doesn’t need profiles or a model runtime.

**Setting `localBash`, even to `{}`, lets anyone with `job_run` execute local commands**, whether or not they have Pi’s `bash` tool. It isn’t a sandbox.

```ts
import { createJobs } from 'bitter-pi/jobs'

export function shellJobs(agentDir: string) {
  return createJobs({
    agentDir, builtins: () => [], childExtensions: [], excludeTools: [],
    settings: { maxConcurrent: 4 }, localBash: { PATH: '/usr/bin:/bin' },
  })
}
```

Bash runs in the caller’s working directory with only the environment you supply here, not a copy of the host’s. It starts with `--noprofile --norc` so personal startup files can’t change `PATH`. Output streams to the job’s log, and the result includes the exit status. To send input later, start the job with `stdin: true`.

`maxConcurrent` counts toward Code Mode worker capacity. **It doesn’t limit the number of jobs.**

To allow only JavaScript jobs, omit `localBash`. `job_run` then needs Code Mode. Scripts can still call any other shell tool you supply.

### MCP servers that are still connecting

A job can end up with more MCP tools than its caller. If it starts before Pi knows a server’s tool names, it gets the server’s name instead and can connect separately. **So selecting only `mcp__lab__view` at the root can still leave `mcp__lab__echo` callable in a job.** Agents also register their own factories independently of the root’s tool list.

To allow only `view`:

- Configure the server in the child factory with `exposure: 'hidden'` and `toolExposure: { view: 'direct' }`.
- Set exclusions in `inputs.excludeTools` as well as on the root.
- Remember that listing and reading MCP resources are separate operations.
- Check permission again before the transport sends a request.

## Other extensions

| Import | What to supply |
| --- | --- |
| `createArchive` from `bitter-pi/archive` | [Explicit sources and a private persistent cache](archive.md#embedded-archive). For example, `createArchive({ pi: sessionsDir, flat: true, cache: archiveCache })`. Provide a way to read the result file before the run ends. |
| `createBrowser` from `bitter-pi/browser` | `createBrowser(browserSocket)`, with the absolute path to the Bitter Browser helper’s Unix socket. |
| `createComputer` from `bitter-pi/computer` | `createComputer(computerSocket)`, with the absolute path to Bitter Computer’s Unix socket. |
| Default exports from `bitter-pi/session`, `bitter-pi/history` and `bitter-pi/store` | Nothing. They use the current Pi session. Store lists keys; Code Mode saves the values. |
| Default export from `bitter-pi/checkpoints` | Nothing. Keep it loaded when you reopen a conversation that used it. |
| Default export from `bitter-pi/system` | Nothing. Use it if you want Bitter Pi’s prompt instead of writing your own. |

**For a real browser or desktop**, [set up the helper](setup.md#desktop-setup) and turn on access there. A socket path selects a helper. It doesn’t install it, grant access or give two sessions separate keyboards, and the person at the desktop can turn access off at any time. Use `ping` to check the connection without reading tabs or taking a screenshot.

## When does a prompt finish?

It depends on how you bind extensions.

**To wait for subagents**, keep the default binding (print mode). In print and JSON modes, `session.prompt()` can still be waiting for them after the main model has answered. Neither mode waits for detached jobs.

**To return the main answer while subagents keep working**, bind with `await session.bindExtensions({ mode: 'rpc', onError })` instead and keep the session open. Subscribe to session events for later replies, because a completion notice can wake the conversation and trigger another model request. With `notify: false`, the caller collects the result with `wait`. Your application can also follow starts and finishes through [extension events](events.md).

A resolved prompt doesn’t mean that a tool succeeded, so check its result. If you enable `compact`, provide Pi’s command context actions, including `waitForIdle`, and [check the continuation](context.md#resuming-in-a-pi-sdk-application) too.

## Interruption and shutdown

| To… | Do this |
| --- | --- |
| Interrupt the current turn | Call `await session.abort()`. Background work can continue. |
| Stop an agent or job | Call `stop` with its ID. A stop receipt doesn’t prove that cleanup finished. |
| Replace a request immediately | Start a new session and deliver only the new answer. Keep the old receipt and account for usage. Interrupting a request can’t undo a write already sent. |
| Close a conversation | Stop accepting requests and block new provider calls and side effects. Cancel and await pending startup, input and authentication work. Then call `await runtime.dispose()` to interrupt active work, and await outstanding prompts separately. |

**Pi can look idle while your application isn’t.** An input hook may still be waiting, for example, so track your own pending operations. Calling `session.dispose()` directly can skip asynchronous shutdown hooks.

**Cleanup can outlast cancellation.** If you stop a JavaScript job while its extensions are starting, the script won’t run later. Shutdown still waits for startup to settle, even after the caller gets a cleanup error. If a hook never finishes opening a connection, cleanup isn’t guaranteed.

**Record usage and session changes before a worker finishes.** Its parent records the result, and where to resume, at completion. If you report usage only at `session_shutdown`, it can be missing from the parent’s records, because the worker can stay open for another request. Appending session entries that late can prevent a saved worker from reopening. Use shutdown only to release resources.

**Some things remain your application’s job:** authorizing each operation when it runs, tracking charges and handling recovery. Session’s estimates can miss usage reported after cancellation, and an in-memory Pi session doesn’t survive a restart.
