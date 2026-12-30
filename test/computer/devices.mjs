import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// Real Unix connections, scripted JSONL peers. Safe even for simulated input.
export async function devices(t, cwd, owner, onRequest) {
  const requests = [], sockets = new Set();
  const paths = { browser: join(cwd, `${owner}.browser`), computer: join(cwd, `${owner}.computer`) };
  for (const [device, path] of Object.entries(paths)) {
    const server = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      createInterface({ input: socket }).on('line', line => {
        const request = { ...JSON.parse(line), device };
        requests.push(request);
        if (onRequest?.(request, socket)) return;
        const { id, method } = request;
        socket.write(JSON.stringify({ id, result: { owner, method } }) + '\n');
      });
    });
    await once(server.listen(path), 'listening');
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
  }
  return { ...paths, requests, sockets };
}
