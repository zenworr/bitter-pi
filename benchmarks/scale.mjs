// Opt-in fixture for turns.mjs. Stream the log so the writer doesn't also retain it in RAM.
import assert from 'node:assert/strict';
import { closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';

const exchanges = 180_000;
const interval = 200;
const cuts = exchanges / interval;
const now = () => performance.now();

export function largeLog(file, header, reply, call, count = exchanges) {
  assert(count > 0 && count % interval === 0);
  const timestamp = new Date().toISOString();
  const payload = '0123456789abcdef'.repeat(1952);
  const fd = openSync(file, 'wx');
  let n = 0, parentId = null, keep;
  let chunk = JSON.stringify(header) + '\n';
  function append(entry) {
    const id = (++n).toString(36);
    chunk += JSON.stringify({ id, parentId, timestamp, ...entry }) + '\n';
    parentId = id;
    if (chunk.length >= 1024 * 1024) {
      writeFileSync(fd, chunk);
      chunk = '';
    }
    return id;
  }
  const message = message => append({ type: 'message', message });
  try {
    for (let i = 1; i <= count; i++) {
      const id = message({ role: 'user', content: 'Inspect sample ' + i, timestamp: Date.now() });
      if (i % interval === interval - 7) keep = id;
      const tool = call('read', { path: 'sample-' + i }, { id: 'tool-' + i });
      message(reply(tool, { stopReason: 'toolUse' }));
      const text = 'sample-' + i + ': ' + (i > count - 8 ? 'ok' : payload);
      message({ role: 'toolResult', toolCallId: tool.id, toolName: tool.name, isError: false,
        content: [{ type: 'text', text }], timestamp: Date.now() });
      message(reply('Checked ' + i));
      if (!(i % interval)) append({ type: 'compaction', summary: 'Samples checked through ' + i,
        firstKeptEntryId: keep, tokensBefore: 90000 });
    }
    writeFileSync(fd, chunk);
  } finally { closeSync(fd); }
  const bytes = statSync(file).size;
  if (count === exchanges) assert(bytes > 5_550_000_000);
  assert.equal(n, 4 * count + count / interval);
  return { entries: n, bytes, cuts: count / interval };
}

// Exercise the actual registered tools after the ordinary-turn measurements.
export async function inspectLog(session) {
  const ctx = session.extensionRunner.createToolContext('measure', undefined);
  const measure = async name => {
    const tool = session.getToolDefinition(name);
    const start = now();
    const { structuredContent: data, isError } = await tool.execute('measure', {}, undefined, undefined, ctx);
    const ms = now() - start;
    assert(!isError);
    return { data, ms };
  };
  const { data: snapshot, ms: sessionMs } = await measure('session');
  assert.equal(snapshot.compactions.count, cuts);
  const { data, ms: exportMs } = await measure('history');
  assert(data.count >= 4 * exchanges + cuts);
  const bytes = statSync(data.path).size;
  assert(bytes > 5_550_000_000);
  const fd = openSync(data.path, 'r');
  const start = Buffer.alloc(1024);
  try { readSync(fd, start, 0, start.length, 0); } finally { closeSync(fd); }
  assert.equal(JSON.parse(start.toString().split('\n')[0]).text, 'Inspect sample 1');
  const { data: again, ms: reuseMs } = await measure('history');
  assert.deepEqual(again, data);
  return { sessionMs, exportMs, reuseMs, rows: data.count, bytes };
}
