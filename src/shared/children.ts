import { setImmediate } from 'node:timers/promises';
import type { Inbox, Letter } from './mail.ts';
import { createEventBus, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';

// Each child owns its loader bus. Even separately imported controllers see
// the same bus; an independent root opened by a child extension does not.
const channel = 'bitter-pi:child-loader';
export function childBus() {
  const bus = createEventBus();
  bus.on(channel, reply => { if (typeof reply === 'function') reply(); });
  return bus;
}
export function isChild(pi: ExtensionAPI) {
  let child = false;
  pi.events.emit(channel, () => { child = true; });
  return child;
}

// Stagger synchronous SDK setup and fork() over event-loop turns. A turn
// ends at admission, not when the launched work finishes.
export function launchTurns() {
  let turn = Promise.resolve(), remaining = 0, batch = 0;
  return (width = 1, limit = width) => {
    if (width > 1 && remaining > 0) { remaining--; return turn; }
    // Grow only within a burst. Once the last scheduled turn starts, reset
    // even if its agents are still running when the next burst arrives.
    batch = Math.min(limit, Math.max(width, batch * 2));
    remaining = batch - 1;
    const next = turn = turn.then(() => setImmediate());
    if (remaining) next.then(() => { if (turn === next) remaining = batch = 0; });
    return next;
  };
}

// Identity is per invocation. Descendants can outlive every record on this path.
export interface Lineage {
  id: string;
  invocation?: number;
  parent?: Lineage;
  children?: Set<Lineage>;
  // Agent discovery visits live peers and owned agent IDs, not other callers’ archives.
  agentIds?: Set<string>;
  box?: Inbox;
  notice?: Letter;
  stop?: () => void;
  done?: boolean;
  away?: boolean;
  listeners?: Set<(source: Lineage) => void>;
  cancelled?: 'caller' | 'user' | 'supervisor';
  depth: number;
  allowedSubagents?: 'all' | string[];
  excludeTools?: readonly string[];
  anchor: string | null;
}

// Only immutable launch data crosses the program boundary, not the creator session.
export interface ProgramCreator {
  builtins: string[];
  prompt: string;
  thinking: ExtensionContext['thinkingLevel'];
  tools: Pick<ToolDefinition, 'name' | 'promptGuidelines'>[];
}
