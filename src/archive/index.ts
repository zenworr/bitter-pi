import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { onSessionClose } from '../shared/session-close.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import { transcriptCard } from '../shared/activity.ts';

type View = { path: string; count: number };
const remove = (path: string) => rm(path, { recursive: true, force: true });

export default function archive(pi: ExtensionAPI) {
  const active = new Set<string>();
  let generation = 0;
  const reset = async () => {
    generation++;
    const paths = [...active];
    active.clear();
    await Promise.all(paths.map(remove));
  };
  onSessionClose(pi, reset);
  pi.on('session_tree', reset);
  pi.on('agent_end', reset);
  pi.registerTool({
    ...transcriptCard('Archive'),
    name: 'archive',
    label: 'Global history',
    promptGuidelines: ['Archive result paths expire at the end of the run.'],
    description:
      'Export saved conversations across projects to a read-only JSONL file. Returns path and count. Without session: user and assistant text, session (host:source:id), source, timestamp and role.',
    parameters: ours(Type.Object({
      session: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Full session field. On the original host, includes tool calls, results and Pi compaction boundaries.',
        }),
      ),
    })),
    outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
    async execute(_call, { session }, signal, _update, ctx) {
      signal?.throwIfAborted();
      const started = generation;
      const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-global-memory');
      await mkdir(cache, { recursive: true, mode: 0o700 });
      const work = await mkdtemp(join(cache, 'read-'));
      // A reset during the awaits above couldn't see this directory.
      if (started !== generation) {
        await remove(work);
        throw Error('Archive request expired.');
      }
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
        if (!active.has(work)) throw Error('Archive request expired.');
        pi.events.emit('bitter-pi:archive:exported', {
          sessionId: ctx.sessionManager.getSessionId(), source: session ? 'session' : 'index', count: result.count,
        });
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
