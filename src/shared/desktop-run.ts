import { addAbortListener } from 'node:events';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { onSessionClose } from './session-close.ts';

type Run = { signal?: AbortSignal };
type Call = { started: Run; nested: boolean };
type Close = (signal?: AbortSignal) => void;

// Each adapter owns its connections and files. Only Pi's lifetime is shared.
export function desktopRun(pi: ExtensionAPI, name: string, disconnect: Close, dispose: Close) {
  let run: Run = {};
  // Parallel direct and nested calls can share an ID. Pi passes tool_call's
  // validated input object to execute; blocked calls need no strong reference.
  const calls = new WeakMap<object, Call>();
  pi.on('tool_call', e => {
    if (e.toolName === name) calls.set(e.input, { started: run, nested: e.parentToolCallId !== undefined });
  });
  function invalidate() {
    const { signal } = run;
    run = {};
    return signal;
  }
  function cleanup() { dispose(invalidate()); }
  function endRun() { disconnect(invalidate()); }
  // A cancelled tool can delay settlement indefinitely.
  pi.on('agent_start', (_, ctx) => {
    const signal = ctx.signal;
    const owner = run = { signal };
    if (signal) addAbortListener(signal, () => { if (run === owner) cleanup(); });
  });
  // Pi can compact or retry after agent_end. Disconnect now, keep files until
  // settlement. A headless wait may come first. SDK sessions can share a bus,
  // even a session ID, but only one run owns this agent_start signal.
  const off = pi.events?.on?.('bitter-pi:before-drain', signal => {
    if (signal && signal === run.signal) endRun();
  });
  pi.on('agent_end', endRun);
  pi.on('agent_settled', cleanup);
  onSessionClose(pi, () => { off?.(); cleanup(); });

  return {
    get current() { return run; },
    take(args: object) {
      const call = calls.get(args);
      calls.delete(args);
      return call;
    },
    stale(call: Call | undefined) {
      // A nested tool can supply a fresh signal or wait in another hook. Bare
      // SDK calls have no tool_call; disposal still invalidates their replies.
      return call && (call.started !== run || !run.signal || run.signal.aborted);
    },
  };
}
