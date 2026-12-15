/**
 * context.ts — Extract parent conversation context for subagent inheritance.
 */

import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { buildSessionContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { captureHistory, type HistoryAnchor } from "./history.ts";

/** A delayed dispatch (delegation queue or mention) may already have a fixed leaf. */
export function dispatchHistory(ctx: ExtensionContext, leafId?: string | null): HistoryAnchor | undefined {
  const manager = ctx.sessionManager;
  if (!manager?.getLeafEntry) return undefined;
  const anchor = captureHistory(manager);
  if (leafId !== undefined) anchor.leaf = leafId === null ? undefined : manager.getEntry(leafId);
  return anchor;
}

/** SDK dispose() need not emit session_shutdown. */
export function onHistoryDisposal(sessionId: string, reset: () => Promise<void>) {
  const off = registerSessionResourceCleanup(id => {
    if (id !== undefined && id !== sessionId) return;
    off();
    void reset().catch(() => {});
  });
  return off;
}

/** Extract text from a message content block array. */
export function extractText(content: unknown[]): string {
  return content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text ?? "")
    .join("\n");
}

/**
 * Isolated children cannot use custom tools. Retain the active text handoff for them.
 */
export function buildParentContext(ctx: ExtensionContext, anchor?: HistoryAnchor): string {
  // Entries are append-only and a new entry moves the leaf, so the leaf entry
  // fixes the branch. A parallel fan-out then builds this text once, not once per
  // child. Keyed by the entry object, not its ID: IDs are unique only within one
  // session file, and a manager can be switched to another file.
  const leaf = anchor ? anchor.leaf : ctx.sessionManager.getLeafEntry?.();
  if (anchor && (!leaf || anchor.session !== ctx.sessionManager.getSessionId() || ctx.sessionManager.getEntry(leaf.id) !== leaf)) return "";
  const hit = parentContextCache.get(ctx.sessionManager);
  if (leaf && hit?.leaf === leaf) return hit.text;
  const text = renderParentContext(ctx, leaf?.id);
  if (leaf) parentContextCache.set(ctx.sessionManager, { leaf, text });
  return text;
}

const parentContextCache = new WeakMap<object, { leaf: object; text: string }>();

function renderParentContext(ctx: ExtensionContext, leafId?: string): string {
  // Pi applies the latest compaction boundary, including custom compactor summaries.
  const { messages } = buildSessionContext(ctx.sessionManager.getBranch(leafId));
  const parts: string[] = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      const text = typeof msg.content === "string"
        ? msg.content
        : extractText(msg.content);
      if (text.trim()) parts.push(`[User]: ${text.trim()}`);
    } else if (msg.role === "assistant") {
      const text = extractText(msg.content);
      if (text.trim()) parts.push(`[Assistant]: ${text.trim()}`);
    } else if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
      if (msg.summary) parts.push(`[Summary]: ${msg.summary}`);
    }
    // Skip toolResult messages — too verbose for context
  }

  if (parts.length === 0) return "";

  return `# Parent Conversation Context
${parts.join("\n\n")}

---
# Your Task (below)
`;
}
