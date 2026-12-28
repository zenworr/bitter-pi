import { setImmediate } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Inbox, Letter } from './mail.ts';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';

// A child loader can import a separate copy of either extension, even via a symlink.
const key = Symbol.for('bitter-pi:child-loader');
const child: AsyncLocalStorage<boolean> = Reflect.get(process, key) ?? new AsyncLocalStorage<boolean>();
Reflect.set(process, key, child);
export const inChild = <T>(fn: () => T) => child.run(true, fn);
export const isChild = () => child.getStore() === true;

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
  prompt: string;
  thinking: ExtensionContext['thinkingLevel'];
  tools: Pick<ToolDefinition, 'name' | 'promptGuidelines'>[];
}

export interface ProgramAgents {
  inherit?(creator: ProgramCreator): void;
  tools: ToolDefinition[];
  bind(pi: ExtensionAPI): void;
  close(): Promise<void>;
}
