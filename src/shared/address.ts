import { chmodSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// Separate SDK sessions (and extension reloads) share a single host exit hook.
const key = Symbol.for('bitter-pi:address:exit');
function exitHooks() {
  const active = new Set<() => void>();
  return { active, exit() { for (const close of active) close(); } };
}

// One connection carries one newline-terminated message, with no reply.
export function address(post: (from: string, input: string) => void, warn: (error: unknown) => void) {
  if (process.platform === 'win32') return;
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.unref().on('error', () => socket.destroy()).once('close', () => clients.delete(socket));
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    socket.on('data', chunk => {
      const end = chunk.indexOf('\n');
      let message;
      try {
        if (end < 0) { text += decoder.decode(chunk, { stream: true }); return; }
        message = JSON.parse(text + decoder.decode(chunk.subarray(0, end)));
      } catch { return socket.destroy(); }
      socket.destroy();
      if (typeof message?.from === 'string' && message.from && typeof message.input === 'string')
        post(message.from, message.input);
    });
  });
  // macOS has 104 bytes including the NUL. Each lifetime owns a fresh 0700
  // directory, even when two sessions have the same ID.
  const prefix = resolve(tmpdir(), 'bp-');
  let dir: string;
  try {
    dir = mkdtempSync(Buffer.byteLength(prefix + 'XXXXXX/in') < 104 ? prefix : '/tmp/bp-');
  } catch (error) { return warn(error); }
  const path = `${dir}/in`;
  const hooks: ReturnType<typeof exitHooks> = Reflect.get(process, key) ?? exitHooks();
  function close() {
    if (!hooks.active.delete(close)) return;
    if (!hooks.active.size) {
      process.off('exit', hooks.exit);
      Reflect.deleteProperty(process, key);
    }
    server.close();
    for (const socket of clients) socket.destroy();
    try { rmdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(error); }
  }
  if (!hooks.active.size) {
    Reflect.set(process, key, hooks);
    process.on('exit', hooks.exit);
  }
  hooks.active.add(close);
  try {
    server.on('error', warn).listen(path).unref();
    if (!server.listening) return close();
    chmodSync(path, 0o600);
    return { path, close };
  } catch (error) {
    close();
    warn(error);
  }
}
