import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { addAbortListener } from 'node:events';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { onSessionClose } from '../shared/session-close.ts';
import { ours } from '../shared/loadout.ts';
import { transcriptCard } from '../shared/activity.ts';
import { locations } from './locations.mjs';
import type { ArchiveSources, Roots, View } from './types.ts';

type Export = { work: string; worker?: Worker };
// The generation or active set changed: a reset removed this export.
const expired = () => Error('Archive export stopped because the run ended, the branch changed or the session closed. Run Archive again.');
const remove = (path: string) => rm(path, { recursive: true, force: true });

export function createArchive(options: ArchiveSources): ExtensionFactory {
  if (!options?.cache) throw TypeError('Archive requires a private cache directory.');
  const { cache, pi, flat, claude, codex, opencode, exclude, peer } = options;
  const paths = { cache, pi, claude, codex, opencode, exclude, peer };
  for (const [name, path] of Object.entries(paths)) {
    if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path)))
      throw TypeError(`Archive ${name} must be an absolute path.`);
  }
  if (flat !== undefined && typeof flat !== 'boolean') throw TypeError('Archive flat must be a boolean.');
  const roots = { ...paths, flat, host: hostname() };
  return api => register(api, roots);
}

export default function archive(pi: ExtensionAPI) {
  register(pi);
}

function register(pi: ExtensionAPI, configured?: Roots) {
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
  const sources = configured && (['pi', 'claude', 'codex', 'opencode', 'peer'] as const).filter(name => configured[name]);
  pi.registerTool({
    ...transcriptCard('Archive'),
    name: 'archive',
    label: 'Archive',
    description:
      'Export saved conversations across projects. Default: user or assistant text with session, source, timestamp, role and cwd when available. ' +
      'Omits excluded and recognized subagent sessions. ' +
      (sources ? `Configured sources: ${sources.join(', ') || 'none'}. ` : 'Local Codex: sessions/ only, not archived_sessions/. ') +
      (configured?.peer ? 'Local rules do not filter the peer import. ' : '') +
      'Returns path and row count for read-only JSONL. File expires at run end.',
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
      const env = configured ? {} : { ...process.env };
      const roots = configured ?? locations(undefined, env);
      if (!configured && ctx.hasUI) {
        if (env.XDG_CONFIG_HOME && !isAbsolute(env.XDG_CONFIG_HOME))
          ctx.ui.notify('Archive: XDG_CONFIG_HOME is relative. Changing directories may skip your exclusions.', 'warning');
        if (env.XDG_CACHE_HOME && !isAbsolute(env.XDG_CACHE_HOME))
          ctx.ui.notify('Archive: XDG_CACHE_HOME is relative. Conversations may be cached in the current directory.', 'warning');
      }
      const { cache } = roots;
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
          workerData: { work, session, roots },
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
