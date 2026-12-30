import { addAbortListener } from 'node:events';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function terminalSocket(name: 'browser' | 'computer') {
  const runtime = process.platform === 'darwin' ? join(homedir(), 'Library/Caches')
    : process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  return process.env[`BITTER_${name.toUpperCase()}_SOCKET`] || `${runtime}/bitter-${name}/control.sock`;
}

export function cancelled(cause: unknown, detail: string) {
  const message = cause instanceof Error ? cause.message : String(cause);
  return Object.assign(Error(`${message}. ${detail}`, { cause }), { name: 'AbortError' });
}

type Deadline = {
  signal?: AbortSignal;
  timeoutMs: number;
  timeout: string;
  uncertainty: string;
  interrupt?: () => void;
};

export type Replies<T> = ReadonlyMap<number, PromiseWithResolvers<T>>;

// One connection owns its pending calls. Never replay a command or carry a
// response into a new connection. Each adapter consumes complete JSONL batches.
export function connect<T>(path: string, receive: (data: Buffer, replies: Replies<T>) => void,
  lostMessage: string, onLost: (error: unknown, connected: boolean) => unknown) {
  const socket = createConnection(path);
  const pending = new Map<number, PromiseWithResolvers<T>>();
  let connected = false, closed = false;
  socket.once('connect', () => { connected = true; });
  function close(reason: unknown, lost = false) {
    if (closed) return;
    closed = true;
    socket.destroy();
    // A listener can cancel tool calls synchronously on loss. The connection
    // is already closed: keep the original failure for every pending request.
    if (lost) {
      try { reason = onLost(reason, connected); }
      catch (writeError) { if (reason !== writeError) reason = Error(`${reason} ${writeError}`, { cause: reason }); }
    }
    for (const reply of pending.values()) reply.reject(reason);
    pending.clear();
  }
  async function listen() {
    const tail: Buffer[] = [];
    try {
      for await (const chunk of socket) {
        if (closed) return;
        const end = chunk.lastIndexOf(10) + 1;
        if (end) {
          const lines = chunk.subarray(0, end);
          receive(tail.length ? Buffer.concat([...tail, lines]) : lines, pending);
          tail.length = 0;
        }
        if (end < chunk.length) tail.push(chunk.subarray(end));
      }
      if (!closed) close(Error(lostMessage), true);
    } catch (e) {
      if (closed) return;
      if (connected && socket.errored === e && e instanceof Error) e = Error(`${lostMessage} ${e.message}`, { cause: e });
      close(e, true);
    }
  }
  void listen();
  async function request(id: number, line: string, { signal, timeoutMs, timeout, uncertainty, interrupt }: Deadline) {
    if (closed) throw Error('Connection closed. Request not sent.');
    const reply = Promise.withResolvers<T>();
    pending.set(id, reply);
    function stop(error: Error) {
      if (closed) return;
      reply.reject(error);
      interrupt?.();
    }
    const timer = timeoutMs ? setTimeout(() => stop(new DOMException(
      `No reply within ${timeoutMs} ms. ${timeout}`, 'TimeoutError')), timeoutMs).unref() : undefined;
    const abort = signal && addAbortListener(signal, () => stop(cancelled(signal.reason, uncertainty)));
    try {
      socket.write(line);
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      abort?.[Symbol.dispose]();
      pending.delete(id);
    }
  }
  return { socket, request, close, get closed() { return closed; } };
}
