/**
 * default-agents.ts — Embedded default agent configurations.
 *
 * These are always available but can be overridden by user .md files with the same name.
 */
const READ_ONLY_TOOLS = ["read", "bash", "grep", "find", "ls"];
export const DEFAULT_AGENTS = new Map([
    [
        "general-purpose",
        {
            name: "general-purpose",
            displayName: "Agent",
            description: "General-purpose research, code search and multi-step execution.",
            // builtinToolNames omitted — means "all available tools" (resolved at lookup time)
            // inheritContext / runInBackground / isolated omitted — strategy fields, callers decide per-call.
            // Setting them to false would lock callsite intent (see resolveAgentInvocationConfig in invocation-config.ts).
            extensions: true,
            skills: true,
            // Claude Code's general-purpose (`tools: ["*"]`) keeps its Agent tool;
            // Explore and Plan disallow it. Delegation grants this agent nothing it
            // lacks — it already has every tool — so the privilege-boundary reason
            // nesting is opt-in for custom agents does not apply here.
            allowedSubagents: "all",
            systemPrompt: "",
            promptMode: "append",
            isDefault: true,
        },
    ],
    [
        "Explore",
        {
            name: "Explore",
            displayName: "Explore",
            description: "Fast read-only search agent for files, symbols and references.",
            builtinToolNames: READ_ONLY_TOOLS,
            extensions: true,
            skills: true,
            // No model: Explore inherits the session's, as in Claude Code. A pin here
            // outranked the caller and resolved through any provider with a key
            // (#175, #350); a same-named agent file can still pin one.
            systemPrompt: "You are a file search specialist. Locate relevant code and report findings with precise file references. READ-ONLY: do not create, change, move or delete files, including temporary files, or run tools that change state.",
            promptMode: "replace",
            isDefault: true,
        },
    ],
    [
        "Plan",
        {
            name: "Plan",
            displayName: "Plan",
            description: "Step-by-step implementation plans with critical files and architectural trade-offs.",
            builtinToolNames: READ_ONLY_TOOLS,
            extensions: true,
            skills: true,
            systemPrompt: "You are a software architect. Propose an implementation plan grounded in this codebase, including dependencies and trade-offs. READ-ONLY: do not create, change, move or delete files, including temporary files, or run tools that change state.",
            promptMode: "replace",
            isDefault: true,
        },
    ],
]);
