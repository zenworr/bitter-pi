import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

// A child loader can import a separate copy of either extension, even via a symlink.
const key = Symbol.for('bitter-pi:child-loader');
const child: AsyncLocalStorage<boolean> = Reflect.get(process, key) ?? new AsyncLocalStorage<boolean>();
Reflect.set(process, key, child);
export const inChild = <T>(fn: () => T) => child.run(true, fn);
export const isChild = () => child.getStore() === true;

// Identity is per invocation. Descendants can outlive every record on this path.
export interface Lineage {
  parent?: Lineage;
  cancelled?: boolean;
  generation?: number;
  depth: number;
  allowedSubagents?: 'all' | string[];
  excludeTools?: readonly string[];
  anchor: string | null;
}

export interface JobBridge {
  install(pi: ExtensionAPI): void;
  open(line: Lineage): void;
  close(): void;
}

export interface ProgramAgents {
  tools: ToolDefinition[];
  close(): Promise<void>;
}
