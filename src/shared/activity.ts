import { createRequire } from 'node:module';
import type { Theme } from '@earendil-works/pi-coding-agent';
import * as tui from '@earendil-works/pi-tui';

export type Section = {
  name: 'agent' | 'job'; count: number; timed: boolean;
  overflow?(shown: number): string;
  render(width: number, limit: number, now: number, theme: Theme): string[];
};

// Native, type-checked view factories keep synchronous renderers off Pi's
// transform path. Bind to Pi's own TUI; reload just the requested module.
const load = createRequire(import.meta.url);
export function fresh(path: string) {
  const file = load.resolve(path);
  delete load.cache[file];
  return load(file);
}
const common: typeof import('./display.cjs') = fresh('./display.cjs');
const display = common(tui);
export type Display = typeof display;
export const { maxRows, notice, disclosure, shortId, elapsed, short, cell, money, single, plain, clean, transcriptCard, hints } = display;

const panel: typeof import('./panel.cjs') = fresh('./panel.cjs');
export const activity = panel(tui, maxRows);

export function agentView() {
  const make: typeof import('../agents/roster.cjs') = fresh('../agents/roster.cjs');
  return make(tui, display);
}
let session: ReturnType<typeof import('../session/cards.cjs')> | undefined;
export function sessionCards() {
  if (session) return session;
  const make: typeof import('../session/cards.cjs') = fresh('../session/cards.cjs');
  return session = make(tui, display);
}
