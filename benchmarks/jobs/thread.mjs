// Local stdio MCP. One append per event; a single process owns each connection.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

let seq = 0;
function record(data) {
  const at = Number(process.hrtime.bigint()) / 1e6;
  appendFileSync(process.argv[2], JSON.stringify({ at, pid: process.pid, rss: process.memoryUsage.rss(), ...data }) + '\n');
}
const tool = { name: 'replies', description: 'Read one fixture thread.', inputSchema: { type: 'object',
  properties: { key: { type: 'string' }, change: { type: 'integer' } }, required: ['key', 'change'] } };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  if (method === 'initialize') {
    record({ seq });
    send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
  } else if (method === 'tools/list') send({ tools: [tool] });
  else if (method === 'ping') send({});
  else if (method === 'tools/call' && params.name === tool.name) {
    const { key, change } = params.arguments;
    record({ key, seq: ++seq });
    const messages = [{ id: 1, text: 'earlier' }];
    if (seq >= change) messages.push({ id: 2, text: `new:${key}!` });
    send({ content: [{ type: 'text', text: JSON.stringify({ messages, metadata: seq }) }] });
  } else throw Error(method);
}
