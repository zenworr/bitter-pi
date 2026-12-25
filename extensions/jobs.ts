import { join as processes } from '../src/shared/processes.ts';
import * as mail from '../src/shared/mail.ts';
import { isCodeMode, ours } from '../src/shared/loadout.ts';
import { processCard } from '../src/shared/cards.ts';
import { isChild, launchTurns } from '../src/shared/children.ts';
import { bashEnv, claimWorker, registerWorkers } from '../src/shared/workers.ts';
import { onDispose } from '../src/shared/session-close.ts';
import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Type } from 'typebox';
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from '@earendil-works/pi-coding-agent';

// Pi supplies the SDK even on a bare Git install. Node loads the synchronous Jobs
// graph natively. Refresh only our own files; existing sessions retain their graph.
let runtime: Promise<typeof import('../src/jobs/program.ts')> | undefined;
export const host = { isCodeMode, ours, launchTurns, processCard, processes, mail, bashEnv, claimWorker, loadProgram: () => runtime ??= import('../src/jobs/program.ts'),
  loadActivity: () => import('../src/shared/activity.ts'), visibleWidth, Type, onDispose, sliceByColumn, stripTerminalSequences, truncateToWidth,
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail };
function bootstrap(): typeof import('../src/jobs/index.cjs') {
  const load = createRequire(import.meta.url);
  const dir = dirname(load.resolve('../src/jobs/index.cjs'));
  for (const file of readdirSync(dir)) {
    const key = join(dir, file);
    if (file.endsWith('.cjs') && load.cache[key]?.loaded) delete load.cache[key];
  }
  for (const file of ['display', 'snapshots']) delete load.cache[load.resolve(`../src/shared/${file}.cjs`)];
  Object.assign(load('../src/jobs/host.cjs'), host);
  return load('../src/jobs/index.cjs');
}
// Loading a child extension must not evict the live root's module graph.
let jobs = isChild() ? undefined : bootstrap();
export default function background(pi: Parameters<ReturnType<typeof bootstrap>>[0]) {
  if (isChild()) return;
  registerWorkers(pi);
  (jobs ??= bootstrap())(pi);
}
