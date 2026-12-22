import { chmodSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// Separate SDK sessions (and extension reloads) share a single host exit hook.
const key = Symbol.for('bitter-pi:address');
function registry() {
  const active = new Set<{ id: string; duplicate: boolean; close(): void }>();
  return { active, exit() { for (const listener of active) listener.close(); } };
}

// One connection carries one newline-terminated message, with no reply.
export function address(id: string, post: (from: string, input: string) => void, warn: (error: unknown) => void) {
  if (process.platform === 'win32') return;
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.unref().on('error', () => socket.destroy()).once('close', () => clients.delete(socket));
    let text = '';
    socket.setEncoding('utf8').on('data', chunk => {
      const end = chunk.indexOf('\n');
      if (end < 0) { text += chunk; return; }
      socket.destroy();
      let message;
      try { message = JSON.parse(text + chunk.slice(0, end)); } catch { return; }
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
  const hooks: ReturnType<typeof registry> = Reflect.get(process, key) ?? registry();
  const listener = { id, path, close, duplicate: false };
  function close() {
    if (!hooks.active.delete(listener)) return;
    if (!hooks.active.size) {
      process.off('exit', hooks.exit);
      Reflect.deleteProperty(process, key);
    }
    server.close();
    for (const socket of clients) socket.destroy();
    rmdirSync(dir);
  }
  if (!hooks.active.size) {
    Reflect.set(process, key, hooks);
    process.on('exit', hooks.exit);
  }
  for (const peer of hooks.active) if (peer.id === id) peer.duplicate = listener.duplicate = true;
  hooks.active.add(listener);
  try {
    server.on('error', warn).listen(path).unref();
    if (!server.listening) return close();
    chmodSync(path, 0o600);
    return listener;
  } catch (error) {
    close();
    warn(error);
  }
}
