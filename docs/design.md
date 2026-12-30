# Design

> Fix the form that loses my address when I click **Save**. Check that the address is still there after I reload the page.

**You set the goal and decide what the agent may use.** You don’t have to specify how many agents to launch or which tools to call in what order. Here are some ways the agent could investigate:

- **Check the original evidence.** [History](context.md#history) can recover a test failure from before Pi summarized the conversation. [Archive](archive.md) can find an earlier discussion in another project. Both return files. With a file reader, the agent can look up the exact wording or tool output rather than rely on what a summary happened to keep.
- **Divide the work.** One agent can trace the save request while another checks the database code. They have separate conversations but share the filesystem. The parent can read each agent’s result or inspect its [transcript](agents.md#results-and-transcripts). Conversation sharing in the other direction is [off by default](agents.md#instructions-and-conversation-access).
- **Verify what you see.** With access enabled, the agent can use [Browser](browser.md#access-and-privacy) to reload the page and check the address, or [Computer](computer.md#access-and-privacy) to check a desktop app. The person at the desktop controls each switch and its duration. Installing the helpers doesn’t grant access. Loading either Pi extension doesn’t start a helper or poll for changes.

Bitter Pi is designed for frontier models that can plan and adjust as they work. Smaller models may need more direction from you. The name comes from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html).

## One set of extensions

The Pi terminal and [applications using Pi’s Node.js SDK](sdk.md) load the same extension code. The terminal discovers local settings, profiles and resources. An application passes extension factories to Pi’s resource loader and supplies the inputs each extension needs. For example, it can load Jobs without defining any agent profiles.

Pi owns the agent loop in both cases. It calls the model, dispatches tools, manages the conversation and handles compaction. Bitter Pi coordinates the work it starts, while the host decides which requests to accept and what each conversation can access.

[Agents](agents.md) runs separate Pi conversations you can resume. [Jobs](jobs.md) runs shell commands and JavaScript programs. Either provides the same [coordination tools](coordination.md). On Unix, the terminal extensions open a private [session socket](coordination.md#session-socket) for messages even before you launch any work.

To keep track of a large team, an agent can check which tasks are still running and collect individual results by ID. The default [concurrency limit](agents.md#settings) is 10 subagents. In a [terminal stress test](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#stress-tests) with 1,000 subagents and 240 jobs, replies were scripted. Typing slowed as results arrived together. That test measures how Pi handles the load, not how quickly 1,000 models could solve a task.

When a conversation closes, the shared Processes code stops accepting new work and starts cleanup for both extensions together, regardless of load order. Collecting a result is separate from reporting [usage](context.md#usage-and-cost). For example, a subagent can report its usage even if its parent never asks for the result.

## Why not just Bash?

Bash can run a test in the background and search its log. On its own, it can’t wake an idle Pi conversation when the test finishes, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi handles those parts. The agent can still use ordinary shell tools to process the files.

[The Bitter Pi philosophy](../PHILOSOPHY.md) explains how we decide which capabilities belong in an extension and what the model should know without asking.

## Calling tools from another extension

**Await `ctx.executeTool()` before your tool returns and pass through the caller’s cancellation signal.** Otherwise a call you start in one run can take effect in another.

For example, a hook can delay a Browser or Computer call until the next run. When the call reaches the extension’s `tool_call` handler, Pi exposes the new run’s signal there. Ending the original run normally doesn’t abort its signal. Passing an unrelated signal can also prevent an explicit abort from reaching the call.

We reproduced this with nested calls to Pi’s built-in `read` too, not with direct calls. In our tests, Pi’s bundled Code Mode cancelled pending calls when the script ended or was aborted.
