# Bitter Pi philosophy

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). Our bet is that future frontier models will be better than we are at deciding how to divide a task, what to remember and how to check their work. We want those improvements to pay off the day you switch models, without waiting for a new release of Bitter Pi.

## § 1 What belongs in Bitter Pi

**(1)** Pi knows which branch of a conversation is active. The agent already knows how to search a file with `rg` or `jq`. Bitter Pi’s contribution is to make that branch available as a file. A custom search tool would make us guess which questions the agent will want to ask.

**(2)** Code Mode already saves and retrieves values by key. After compaction, the model may have forgotten the keys. [Store](docs/context.md#store) lists the keys and the size of each entry. If Pi adds that operation, we can retire Store.

**(3)** Pi runs the agent loop. The Pi CLI and applications built with the [Pi SDK](docs/sdk.md) use the same extensions. The Pi CLI can discover local resources; an application can supply its own. Each extension is optional. An application can run background jobs without adopting our system prompt or giving the agent access to anyone’s saved conversations.

## § 2 Parallel work

**(1)** With [Agents](docs/agents.md), each subagent has a separate conversation. A parent can inspect its subagents’ transcripts, and peers can message each other directly. The parent shouldn’t have to relay every question or fit the whole team’s work into one context window. Sharing the parent’s own conversation is a separate choice.

**(2)** The agent can use [Jobs](docs/jobs.md) to run Bash commands in the background. We wanted the same freedom for work that needs Pi tools. A background Code Mode program can call those tools, launch subagents and collect their results without a round trip to the model for every step.

**(3)** Both extensions use the same [coordination tools](docs/coordination.md). A completion notice can wake an idle conversation. The result remains available by ID, so the agent can decide when to read it. Receiving a hundred notices shouldn’t mean putting a hundred full results into context.

## § 3 Conversation history as memory

**(1)** A saved preference can go stale the moment you change your mind. The original conversation remains an accurate record of what you asked for at the time. We’d rather let the agent trace a decision through subsequent corrections than rely on an earlier model to predict which details would matter today.

**(2)** [History](docs/context.md#history) follows the current branch, including messages and tool results from before compaction. [Archive](docs/archive.md) crosses session, project and application boundaries. A decision made in Claude Code can matter in the Pi CLI months later. Both return files so the agent can search the record without sending the whole thing to a model.

## § 4 What the model sees

**(1)** [System](docs/system.md) describes the available tools and how Pi handles context. It leaves out advice about how to organize the work. Whether Code Mode can run calls concurrently is a fact about the environment. Whether two particular calls should run concurrently depends on the task.

**(2)** [Session](docs/context.md#session) gives the model a short reading after each turn. It can see how long the tools took, how much context their results used and how much work is still running without spending another turn asking. Detailed usage and cost are available on demand. Knowing when Pi will compact and what it will keep lets the model decide whether to request compaction earlier.

**(3)** With [Checkpoints](docs/context.md#checkpoints), we prefer the provider’s native compaction when available. A provider may be able to preserve model state that a summarizer reading the visible transcript never receives. The trade-off is portability: another model may need a text summary. Either way, the agent can consult History for the original exchange.

## § 5 Checking the result where you use it

**(1)** A fresh browser profile can behave differently from the one where you’re signed in. [Browser](docs/browser.md) connects to your existing Chromium profile and exposes the Chrome DevTools Protocol. [Computer](docs/computer.md) gives the agent access to native accessibility APIs, screenshots and input. The agent can compare what an application reports with what actually appears on your screen. Keeping the native interfaces available lets it investigate behavior we never anticipated when writing the extensions.

**(2)** You grant access where you can see its effects, even when the agent runs elsewhere. Bitter Browser and Bitter Computer each have a switch and a timer. One switch per application means you can disconnect everyone at once, but you can’t grant access to just one agent. While access is on, any program running under your operating system account can use it. The same applies to a remote account if you [forward access over SSH](docs/connect.md).

## § 6 What counts as fast

**(1)** We want a single session to handle hundreds or thousands of agents and jobs over its lifetime. The test is whether you can still type, follow a conversation and stop work promptly as results arrive, and whether starting the next job gets slower as the session grows.

**(2)** Finding out what’s happening should be quick, too. The Pi CLI shows which agents are active and what roles they have. When you follow a subagent’s conversation, a long tool result takes one line until you open it. You can see the next thing the agent did without scrolling past a log.

**(3)** A tool can return in milliseconds and still slow down the rest of the session by filling the context window. That’s why we [measure](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md) how much text reaches the model, including the cost of describing tools it may never call.
