// What the scripted browser and desktop share: sockets, backpressure and answers for the scenario.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';

export const sha = data => createHash('sha256').update(data).digest('hex');
export const line = value => Buffer.from(JSON.stringify(value) + '\n');
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const report = (key, value = true) => process.connected && process.send({ key, value });
export async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Events sent on one connection, to compare with the file Pi writes. */
export class Log {
  hash = createHash('sha256');
  count = 0;
  batch(size, event) {
    const data = Buffer.concat(Array.from({ length: size }, () => line(event(this.count++))));
    this.hash.update(data);
    return data;
  }
  async matches(file, ending = '') { return await digest(file) === this.hash.copy().update(ending).digest('hex'); }
}

export const stats = { connections: 0, open: 0, peak: 0 };

/** connect(socket) returns { handle(request), closed() }. */
export function serve(path, connect, answers) {
  createServer(raw => {
    stats.connections++;
    stats.peak = Math.max(stats.peak, ++stats.open);
    const socket = {
      gone: false,
      // Each message is one write, so concurrent replies can't land inside each other.
      async write(data) {
        if (socket.gone || raw.write(data)) return;
        await Promise.race([once(raw, 'drain'), closed]).catch(() => {});
      },
      reply: (id, json) => socket.write(Buffer.concat([Buffer.from(`{"id":${id},"result":`), Buffer.from(json), Buffer.from('}\n')])),
      end: () => raw.end(),
    };
    const { handle, closed: onClosed } = connect(socket);
    const closed = new Promise(resolve => raw.on('close', () => {
      stats.open--;
      socket.gone = true;
      resolve();
      onClosed?.();
    }));
    raw.on('error', () => {}); // Cancelling a run resets connections. 'close' follows.
    createInterface({ input: raw }).on('error', () => {}).on('line', text => void handle(JSON.parse(text)));
  }).listen(path, () => report('ready'));
  process.on('message', async ({ key, kind, ...more }) => {
    let value;
    try { value = await answers[kind](more); } catch (error) { value = String(error); }
    report(key, value);
  });
  process.on('disconnect', () => process.exit());
}
