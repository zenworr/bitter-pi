# Bitter Pi philosophy

Bitter Pi takes its name from Rich Sutton's [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). Our bet is that future frontier models will be better than we are at deciding how to divide a task, what to remember and how to check their work. We want those improvements to pay off the day you switch models, without waiting for a new release of Bitter Pi.

So we try not to build our own strategies into the extensions. We'd rather give the agent more it can do and more it can see, then let it work out the rest.

## Add what's missing, then get out of the way

Pi already runs the agent loop, and the agent already knows how to use a shell. An extension has to offer something neither of them can. Bash can run a test in the background, for example, but it can't wake an idle conversation when the test finishes.

Where the agent already has good tools, we give it something to use them on. Transcripts and process listings arrive as files because `rg` and `jq` can answer questions we'd never have thought to build a search tool for.

[System](docs/system.md) applies the same idea to the prompt. It tells the model what's possible and leaves out our advice on how to work. Advice written for today's model is likely to hold back the next one.

You can load each extension on its own, so you don't have to agree with all of this to use some of it. We're also happy to delete things. [Store](docs/context.md#store) fills a small gap in Pi's Code Mode, and if Pi fills it first, Store can go.

## Let the agent run anything in the background

A test suite, a dev server, a benchmark, a reminder to itself an hour from now: if the agent can run it, it should be able to run it in the background and get on with something else.

That includes whole programs. With [Jobs](docs/jobs.md), a background script can call Pi tools, launch subagents and act on what they find without going back to the model at every step. We don't have a list of approved uses. The best ones will probably be things we didn't think of.

[Agents](docs/agents.md) doesn't come with a prescribed team structure either. Subagents can delegate further and message their peers directly, so the parent doesn't have to relay every question. A parent can open the full transcript of any subagent it launched and see how it reached an answer. It can also share its own conversation when it launches one. We want as few barriers to collaboration as we can manage.

We're aiming for hundreds or thousands of agents and jobs in one session, with you still able to type, follow along and stop any of it. Typing does slow down when a lot of results arrive at once, and we [publish those measurements](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#stress-tests) too.

## The record is the memory

We don't build agent memory. Most memory systems ask a model to decide today what will matter in six months, then trust that note after everything around it has changed.

What actually happened doesn't go out of date. You may have changed your mind three times, but the conversation shows all three, in order. So we give the agent the conversation. [History](docs/context.md#history) reaches back past compaction on the current branch. [Archive](docs/archive.md) reaches across projects, and into Claude Code, Codex and OpenCode too. You don't lose your past decisions by changing tools.

This does ask more of the agent. It has to go looking, and follow the chronology to find out which decision still stands. We expect models to keep getting better at that. A detail that a summary left out isn't coming back.

## An agent should know its own situation

We can't expect an agent to manage its time and context if it can't see either. After each turn, [Session](docs/context.md#session) tells it the time, how full its context is, how much the last tools added and what's still running. It can look up what the work has cost whenever it wants to know.

It can act on that, too. An agent that has just finished a long investigation may know that now is a good time to compact. It can ask for that itself instead of waiting to hit a limit halfway through the next step.

When it does compact, we prefer the provider's own method. A provider may be able to draw on reasoning that it never exposes to clients, which no outside summarizer can do. That's the bet behind [Checkpoints](docs/context.md#checkpoints). The cost is portability: another model may need a text summary instead. The original messages are still in History either way.

Context is also why we care about the size of everything we send. A tool that returns in milliseconds can still slow the agent down by filling its window with text it didn't need.

## Let it use your real browser and desktop

An agent that can check its own work can find its own mistakes. For a lot of software, that means opening it and looking.

A separate automation browser isn't signed in to your accounts, and many sites block it. [Browser](docs/browser.md) uses the Chromium profile you already have. [Computer](docs/computer.md) does the same for your desktop. We keep them close to the native interfaces, including the Chrome DevTools Protocol, rather than offering a short menu of actions we thought an agent might need. When something odd happens, it can investigate with the same protocol a developer's tools would use.

That's a lot of power, so you control it on the machine you're sharing: one switch for the browser, one for the desktop, each with a timer. There are no access rules to configure in Pi.

The simplicity has a real cost. While a switch is on, any program running under your account can use that access, not just Pi. We chose it anyway, because a switch you understand and can reach is one you'll actually use.