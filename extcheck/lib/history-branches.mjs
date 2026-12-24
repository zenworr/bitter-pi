// node history-branches.mjs FILE EXCHANGES: a shared conversation, then a branch to the right
// and the current one to the left. Only the right branch removes the first question.
import { closeSync, openSync, writeSync } from 'node:fs';
import { fauxAssistantMessage as reply, fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';

const [file, size] = process.argv.slice(2);
const header = SessionManager.inMemory(process.cwd()).getHeader();
const fd = openSync(file, 'w');
let parentId = null, entries = 0, clock = Date.parse(header.timestamp), chunk = JSON.stringify(header) + '\n';
function add(entry, id = `e${entries}`) {
  chunk += JSON.stringify({ id, parentId, timestamp: new Date(clock++).toISOString(), ...entry }) + '\n';
  entries++;
  parentId = id;
  if (chunk.length > 1 << 20) flush();
}
function flush() { writeSync(fd, chunk); chunk = ''; }
const message = (m, id) => add({ type: 'message', message: { timestamp: clock, ...m } }, id);
const user = content => message({ role: 'user', content });

const output = 'checked offsets and labels\n'.repeat(40);
for (let i = 0; i < +size; i++) {
  user(`trunk-${i}`);
  message(reply([fauxToolCall('read', { path: `sample-${i}.txt` }, { id: `call-${i}` })], { stopReason: 'toolUse' }));
  message({ role: 'toolResult', toolCallId: `call-${i}`, toolName: 'read', content: [{ type: 'text', text: output }], isError: false });
  message(reply(`Checked ${i}.`));
}
// Keep the model's context small, so that a turn costs the same at every size.
add({ type: 'compaction', firstKeptEntryId: parentId, tokensBefore: 1000, summary: 'Checked the samples.' });
const fork = parentId;
user('right-start');
add({ type: 'context_edit', targetId: 'e0', replacement: null });
message(reply('Right.'), 'right-end');
parentId = fork;
user('left-start');
message(reply('Left.'));
flush();
closeSync(fd);
