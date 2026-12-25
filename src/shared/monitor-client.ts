import { randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { basename } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi can load each extension through a different module graph. Managers survive
// agent resumes; the agent_start signal is shared only within one run.
const key = Symbol.for('bitter-pi:monitor');
interface Monitor {
  sessions: WeakMap<object, { alias: string; name?: string }>;
  runs: WeakMap<object, string>;
}
const monitor: Monitor = Reflect.get(process, key) ?? { sessions: new WeakMap(), runs: new WeakMap() };
Reflect.set(process, key, monitor);

function session(manager: object) {
  let value = monitor.sessions.get(manager);
  if (!value) monitor.sessions.set(manager, value = { alias: randomUUID().slice(0, 8) });
  return value;
}

export function setMonitorName(manager: object, name: string) {
  session(manager).name = name;
}

function label(value: string) {
  if (/[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return '';
  return Array.from(value.trim()).slice(0, 64).join('').trimEnd();
}

export function monitorClient({ cwd, sessionManager }: ExtensionContext, run: object) {
  let id = monitor.runs.get(run);
  if (!id) monitor.runs.set(run, id = randomUUID());
  // Session titles can be generated from prompts. Use explicit child names only.
  const { alias, name = '' } = session(sessionManager);
  return {
    id, session: alias, name: name.includes(sessionManager.getSessionId()) ? 'Pi' : label(name) || 'Pi',
    project: cwd && cwd !== homedir() ? label(basename(cwd)) : '', host: label(hostname().split('.')[0]),
  };
}
