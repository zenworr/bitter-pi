import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { addAbortListener } from 'node:events';
import { onSessionClose } from '../shared/session-close.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import { transcriptCard } from '../shared/activity.ts';

type View = { path: string; count: number };
type Export = { work: string; worker?: Worker };
// The generation or active set changed: a reset removed this export.
const expired = () => Error('Archive export stopped because the run ended, the branch changed or the session closed. Run Archive again.');
const remove = (path: string) => rm(path, { recursive: true, force: true });

export default function archive(pi: ExtensionAPI) {
  const active = new Set<Export>();
  let generation = 0;
  const reset = async () => {
    generation++;
    const exports = [...active];
    active.clear();
    await Promise.all(exports.map(async ({ work, worker }) => {
      // A running worker holds the shared refresh lock and writes to this directory.
      await worker?.terminate();
      await remove(work);
    }));
  };
  onSessionClose(pi, reset);
  pi.on('session_tree', reset);
  // agent_end also fires before an automatic retry or queued message continues the run.
  pi.on('agent_settled', reset);
  pi.registerTool({
    ...transcriptCard('Archive'),
    name: 'archive',
    label: 'Archive',
    description:
      'Export saved conversations across projects. By default, each row contains user or assistant text with its session, source, timestamp, role and cwd when available. ' +
      'Omits excluded and recognized subagent sessions. Local Codex: sessions/ only, not archived_sessions/. ' +
      'Returns the path and row count of a read-only JSONL file. File expires at run end.',
    parameters: ours(Type.Object({
      session: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'The full session field (host:source:id) selects one conversation on its original host, including tool calls, results and Pi compaction boundaries.',
        }),
      ),
    })),
    outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
    async execute(_call, { session }, signal, _update, ctx) {
      signal?.throwIfAborted();
      const started = generation;
      // Capture the profile before awaiting. Worker homedir() still reads the parent environment.
      const env = { ...process.env };
      if (ctx.hasUI) {
        if (env.XDG_CONFIG_HOME && !isAbsolute(env.XDG_CONFIG_HOME))
          ctx.ui.notify('Archive: XDG_CONFIG_HOME is relative. Changing directories may skip your exclusions.', 'warning');
        if (env.XDG_CACHE_HOME && !isAbsolute(env.XDG_CACHE_HOME))
          ctx.ui.notify('Archive: XDG_CACHE_HOME is relative. Conversations may be cached in the current directory.', 'warning');
      }
      const home = homedir();
      const cache = join(env.XDG_CACHE_HOME || join(home, '.cache'), 'pi-global-memory');
      await mkdir(cache, { recursive: true, mode: 0o700 });
      const work = await mkdtemp(join(cache, 'read-'));
      // A reset during the awaits above couldn't see this directory.
      if (started !== generation) {
        await remove(work);
        throw expired();
      }
      const current: Export = { work };
      active.add(current);
      try {
        signal?.throwIfAborted();
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
          env,
          workerData: { work, session, home },
          execArgv: [],
        });
        current.worker = worker;
        // Abort terminates the worker, not its error listener: an error can already be queued.
        const cancel = signal && addAbortListener(signal, () => { void worker.terminate(); });
        const result = await new Promise<View>((resolve, reject) => {
          let view: View | undefined, failure: Error | undefined;
          worker.once('message', value => { view = value; });
          worker.once('error', error => { failure = error; });
          worker.once('exit', () => {
            current.worker = undefined;
            cancel?.[Symbol.dispose]();
            if (failure || !view) reject(failure ?? Error('Archive stopped before the export finished. Retry.'));
            else resolve(view);
          });
        });
        signal?.throwIfAborted();
        if (!active.has(current)) throw expired();
        pi.events.emit('bitter-pi:archive:exported', {
          sessionId: ctx.sessionManager.getSessionId(), source: session ? 'session' : 'index', count: result.count,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: {},
          structuredContent: result,
        };
      } catch (error) {
        if (!active.delete(current)) throw expired();
        await remove(work);
        signal?.throwIfAborted();
        throw error;
      }
    },
  });
}
