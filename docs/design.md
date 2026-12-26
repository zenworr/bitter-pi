# Design

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html).

- **The model organizes the work.** It decides when to delegate, what to run in parallel, which messages to retrieve and how to inspect a page. Bitter Pi is designed for frontier models. Smaller models may need more direction from you.
- **You control access.** The setup commands install the desktop helpers. The person at the desktop decides when to allow access and for how long.
- **Background activity.** Loading Browser or Computer doesn’t start a helper or poll for changes. On Unix, Agents and Jobs open a private [session socket](coordination.md#session-socket) for messages even before you start work.

## Why not just Bash?

Bash can run a process in the background. It can’t, on its own, wake an idle Pi conversation when the process exits, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi provides that integration and leaves file processing, filtering and scripting to existing tools.

[The Bitter Pi philosophy](../PHILOSOPHY.md) explains which capabilities belong in an extension, what the model should know without asking and how we review those decisions.
