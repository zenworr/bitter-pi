import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import { parseArgs, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { transcriptCard } from '../shared/activity.ts';

type View = { path: string; count: number };
const remove = (path: string) => rm(path, { recursive: true, force: true });

export default function archive(pi: ExtensionAPI) {
  const args = parseArgs(process.argv.slice(2));
  if (args.excludeTools?.includes('memory_search') || args.tools?.includes('-memory_search')) return;
  const active = new Set<string>();
  const reset = async () => {
    const paths = [...active];
    active.clear();
    await Promise.all(paths.map(remove));
  };
  let release: (() => void) | undefined;
  pi.on('session_start', (_, ctx) => {
    const defaults = pi.getSettings().defaultTools;
    if (defaults?.includes('-memory_search') && !defaults.includes('+archive'))
      pi.setActiveTools(pi.getActiveTools().filter((n) => n !== 'archive'));
    const owner = ctx.sessionManager.getSessionId();
    release?.();
    release = registerSessionResourceCleanup((id) => {
      if (!id || id === owner) {
        release?.();
        void reset().catch(console.error);
      }
    });
  });
  pi.on('session_shutdown', () => {
    release?.();
    return reset();
  });
  pi.on('session_tree', reset);
  pi.on('agent_end', reset);
  pi.registerTool({
    ...transcriptCard('Archive'),
    name: 'archive',
    label: 'Global history',
    promptGuidelines: ['The path returned by archive expires when this run ends.'],
    description:
      'Exports conversation history across projects and returns a read-only JSONL path and row count. With no arguments, rows contain user or assistant text, session (host:source:id), source, timestamp and role.',
    parameters: Type.Object({
      session: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'The complete session field from a row, not just the native ID. Returns only that session, including tool calls and results, on its original host.',
        }),
      ),
    }),
    outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
    async execute(_call, { session }, signal) {
      signal?.throwIfAborted();
      const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-global-memory');
      await mkdir(cache, { recursive: true, mode: 0o700 });
      const work = await mkdtemp(join(cache, 'read-'));
      active.add(work);
      try {
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
          workerData: { work, session },
          execArgv: [],
        });
        let result: View;
        try {
          const stopped = new AbortController();
          worker.once('exit', () => stopped.abort());
          const wait = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
          [result] = await once(worker, 'message', { signal: wait });
        } finally {
          await worker.terminate();
        }
        signal?.throwIfAborted();
        if (!active.has(work)) throw Error('History request expired.');
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: {},
          structuredContent: result,
        };
      } catch (error) {
        active.delete(work);
        await remove(work);
        throw error;
      }
    },
  });
}
