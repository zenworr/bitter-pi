// Runs a scripted browser or desktop in its own process and asks it what it saw.
import { fork } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function startPeer(script: string, path: string, spec: object) {
  const child = fork(fileURLToPath(new URL(script, import.meta.url)), [path, JSON.stringify(spec)], { execArgv: [] });
  const waiting = new Map<string, PromiseWithResolvers<any>>();
  let asked = 0, stopped = false;
  function wait(key: string) {
    const deferred = Promise.withResolvers<any>();
    const timer = setTimeout(() => deferred.reject(Error(`The scripted peer never reported ${key}`)), 60_000);
    deferred.promise.catch(() => {}).finally(() => clearTimeout(timer));
    waiting.set(key, deferred);
    return deferred.promise;
  }
  child.on('message', ({ key, value }: any) => waiting.get(key)?.resolve(value));
  child.on('exit', code => {
    if (!stopped) for (const deferred of waiting.values()) deferred.reject(Error(`The scripted peer exited: ${code}`));
  });
  await wait('ready');
  return {
    /** Resolves the next time the peer reports this. */
    heard: wait,
    ask(kind: string, more = {}) {
      const key = 'answer ' + ++asked, answer = wait(key);
      child.send({ key, kind, ...more });
      return answer;
    },
    stop() { stopped = true; child.kill(); },
  };
}
export type Peer = Awaited<ReturnType<typeof startPeer>>;

/** Folders with result and event files that a tool still keeps. */
export function leftovers(home: string, tool: string) {
  const cache = `${home}/.cache/bitter-pi`;
  return existsSync(cache) ? readdirSync(cache).filter(name => name.startsWith(tool + '-')) : [];
}
