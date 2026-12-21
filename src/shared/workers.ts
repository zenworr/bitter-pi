import { delimiter, join } from 'node:path';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionAPI, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { defaultMaxConcurrent, settings } from './settings.ts';

// Jiti can load separate copies for Agents, Jobs and their replacements on reload.
const key = Symbol.for('bitter-pi:workers:v1');
const variable = 'PI_CODEMODE_MAX_WORKERS';
type Policy = { roots: Map<symbol, number>; jobs: Set<symbol>; managed?: string };
const policy: Policy = Reflect.get(process, key) ?? { roots: new Map(), jobs: new Set() };
Reflect.set(process, key, policy);

function ownsValue() {
  // Forget ownership as soon as we observe a host change, even during a Bash spawn.
  if (process.env[variable] !== policy.managed) policy.managed = undefined;
  return policy.managed !== undefined;
}

function update() {
  if (!ownsValue() && process.env[variable] !== undefined) return;
  const { roots, jobs } = policy;
  if (!roots.size && !jobs.size) {
    delete process.env[variable];
    policy.managed = undefined;
    return;
  }
  // Root registrations vote by maximum, not sum: installing both extensions
  // contributes the same base as either alone. Only live jobs are additive.
  const slots = roots.size ? Math.max(...roots.values()) : defaultMaxConcurrent;
  const value = String(slots + 1 + jobs.size);
  if (value !== policy.managed) process.env[variable] = policy.managed = value;
}

export function registerWorkers(pi: ExtensionAPI, effective?: { maxConcurrent: number }): void {
  const root = Symbol();
  let offDispose: (() => void) | undefined;
  function release() {
    offDispose?.();
    offDispose = undefined;
    if (policy.roots.delete(root)) update();
  }
  pi.on('session_start', (_, ctx) => {
    const owner = ctx.sessionManager?.getSessionId?.();
    const config = effective ?? settings(ctx.cwd, !!ctx.cwd && ctx.isProjectTrusted?.() === true);
    policy.roots.set(root, config.maxConcurrent);
    offDispose?.();
    offDispose = registerSessionResourceCleanup(id => {
      if (id === undefined || id === owner) release();
    });
    update();
  });
  pi.on('session_shutdown', release);
}

// Claim before asking Pi for admission. Cancellation and completion can race.
export function claimWorker(): () => void {
  const job = Symbol();
  policy.jobs.add(job);
  update();
  return () => { if (policy.jobs.delete(job)) update(); };
}

export function bashEnv(ctx: ExtensionToolContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SESSION_ID: ctx.sessionManager.getSessionId(),
    PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
    PI_PROVIDER: ctx.model?.provider,
    PI_MODEL: ctx.model?.id,
    PI_REASONING_LEVEL: ctx.thinkingLevel,
  };
  const bin = join(getAgentDir(), 'bin');
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  const path = env[key];
  if (!path?.split(delimiter).includes(bin)) env[key] = path ? bin + delimiter + path : bin;
  if (ownsValue()) delete env[variable];
  return env;
}
