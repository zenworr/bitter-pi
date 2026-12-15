/**
 * prompts.ts — System prompt builder for agents.
 */

import type { AgentConfig, EnvInfo } from "./types.js";

/** Extra sections to inject into the system prompt (memory, skills, etc.). */
export interface PromptExtras {
  /** Persistent memory content to inject (first 200 lines of MEMORY.md + instructions). */
  memoryBlock?: string;
  /** Preloaded skill contents to inject. */
  skillBlocks?: { name: string; content: string }[];
  /**
   * Parent directory the worktree copy was created from. Set only for
   * `isolation: "worktree"` spawns — triggers the block that tells the agent
   * to stay in the copy.
   */
  worktreeBase?: string;
  /** Workflow children without StructuredOutput return their final message. */
  workflowChild?: boolean;
}

/**
 * Build the system prompt for an agent from its config.
 *
 * - "replace" mode: env header + config.systemPrompt (full control, no parent identity)
 * - "append" mode: parent identity and policy + env header + config.systemPrompt
 *
 * Both modes include the active_agent tag for downstream policy extensions.
 *
 * @param parentSystemPrompt  The parent agent's effective system prompt (for append mode).
 * @param extras  Optional extra sections to inject (memory, preloaded skills).
 */
export function buildAgentPrompt(
  config: AgentConfig,
  cwd: string,
  env: EnvInfo,
  parentSystemPrompt?: string,
  extras?: PromptExtras,
): string {
  const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

  const envBlock = `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;

  // A worktree agent is told its cwd twice: by the env block above (the copy)
  // and by whatever names the main checkout — the inherited parent prompt in
  // append mode, or the task prompt in either mode. It follows the latter and
  // works in the shared tree (#187), so resolve the contradiction explicitly.
  const worktreeBlock = extras?.worktreeBase
    ? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree copy of ${extras.worktreeBase}.
Work only inside it — never in ${extras.worktreeBase}, even if other instructions name that path as your working directory.
</worktree_isolation>`
    : "";

  // The script, not a person, reads what this child returns — see
  // `PromptExtras.workflowChild` for why only workflow children get this.
  const workflowBlock = extras?.workflowChild
    ? `\n\n<workflow_child>
Your final message is the task's return value.
</workflow_child>`
    : "";

  // Build optional extras suffix
  const extraSections: string[] = [];
  if (extras?.memoryBlock) {
    extraSections.push(extras.memoryBlock);
  }
  if (extras?.skillBlocks?.length) {
    for (const skill of extras.skillBlocks) {
      extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
    }
  }
  const extrasSuffix = extraSections.length > 0 ? "\n\n" + extraSections.join("\n") : "";

  if (config.promptMode === "append") {
    const identity = parentSystemPrompt || genericBase;

    const customSection = config.systemPrompt?.trim()
      ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
      : "";

    // Stable content first, so children of the same agent type send an
    // identical prefix and reuse each other's prompt cache. The <active_agent>
    // tag and env block vary per call and come after it. A child never reuses
    // the parent's cache: its tool list, which the cache key starts with,
    // differs from the parent's (#497).
    return identity + "\n\n" + activeAgentTag + envBlock + worktreeBlock + workflowBlock + customSection + extrasSuffix;
  }

  // "replace" mode — env header + the config's full system prompt
  const replaceHeader = `You are a pi coding agent sub-agent.

${envBlock}`;

  return activeAgentTag + replaceHeader + worktreeBlock + workflowBlock + "\n\n" + config.systemPrompt + extrasSuffix;
}

/**
 * The part of the parent's rendered system prompt that an append-mode child inherits.
 *
 * Pi renders a prompt as the preamble followed by tagged sections in a fixed order:
 * `tools`, `rules`, `docs` (default preamble only), `addendum`, `project_context`,
 * `skills`, `model` (pi >= 1.9.1), `cwd`, then the sections extensions add during a
 * turn. The child session renders its own `skills` (from its `skills:` setting), its
 * own `model`, its own `cwd` and its own extension sections after the inherited text.
 * Inheriting the parent's copies too listed them twice, showed the parent's skills to
 * children configured with `skills: false` or a preload list, named the parent's model
 * to a child running on another, and left copies that section-editing extensions in
 * the child cannot reach. It also made the result depend on timing:
 * `getSystemPrompt()` includes the extension sections only while the parent's turn runs.
 *
 * Returns the text before the `skills` and `model` sections that directly precede the
 * `cwd` section, or before `cwd` when there are neither. A prompt without the `cwd`
 * section (for example, a forced prompt) is returned unchanged.
 *
 * @param rendered  The parent's `ctx.getSystemPrompt()`.
 * @param cwd  The cwd the parent's prompt was rendered with.
 */
export function inheritableParentPrompt(rendered: string, cwd: string): string {
  const cwdAt = rendered.lastIndexOf(cwdSection(cwd));
  if (cwdAt < 0) return rendered;
  // Pi supplies the child's actual tools separately. Drop only the generated
  // parent inventory, not <tools> examples in project policy or custom prompts.
  return withoutTrailingSections(rendered.slice(0, cwdAt), ["skills", "model"])
    .replace(/^(You are (?:a coding assistant running|an expert coding assistant operating) inside pi,[^\n]*)\n\n<tools>\n[\s\S]*?\n<\/tools>/, "$1");
}

// Only the host-generated line immediately before cwd. Leave other <model>
// text (e.g. examples or project instructions) in the inherited prefix.
const MODEL_SECTION = /\n\n<model>\nYou are powered by the model [^\n]+\n<\/model>$/;

/**
 * The parent's rendered system prompt without its `model` and `cwd` sections, for a
 * session that renders its own `model` and `cwd` after the prompt it is given and adds
 * nothing else.
 *
 * Everything else is kept, including `skills` (the session loads none) and sections
 * after `cwd` (extension sections present while the parent's turn runs). A prompt
 * without the `cwd` section (for example, a forced prompt) is returned unchanged.
 *
 * @param rendered  The parent's `ctx.getSystemPrompt()`.
 * @param cwd  The cwd the parent's prompt was rendered with.
 */
export function withoutSessionSections(rendered: string, cwd: string): string {
  const section = cwdSection(cwd);
  const at = rendered.lastIndexOf(section);
  if (at < 0) return rendered;
  return withoutTrailingSections(rendered.slice(0, at), ["model"]) + rendered.slice(at + section.length);
}

/** The `cwd` section as pi renders it after the preceding section. */
function cwdSection(cwd: string): string {
  return `\n\n<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`;
}

/**
 * `head` without the sections named in `names` at its end, in any order. Only sections
 * pi renders from the session's own state are named, so a preamble that ends in a
 * tagged block of its own (a custom SYSTEM.md) keeps it.
 */
function withoutTrailingSections(head: string, names: readonly string[]): string {
  let rest = head;
  for (;;) {
    const name = names.find((n) => rest.endsWith(`\n</${n}>`));
    const at = name === undefined ? -1 : rest.lastIndexOf(`\n\n<${name}>\n`);
    if (at < 0 || (name === "model" && !MODEL_SECTION.test(rest))) return rest;
    rest = rest.slice(0, at);
  }
}

/** Fallback base prompt when parent system prompt is unavailable in append mode. */
const genericBase = "You are a general-purpose coding agent.";
