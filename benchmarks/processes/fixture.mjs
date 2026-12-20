// Keep added IDs distinct from the turns fixture’s base-36 sequence. Each run
// gets a fresh session ID and branch suffix.
import { appendFileSync, statSync } from 'node:fs';
import { fauxAssistantMessage as reply, fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { largeLog } from '../scale.mjs';

const [file, size, retained] = process.argv.slice(2);
const header = SessionManager.inMemory(process.cwd()).getHeader();
const log = largeLog(file, header, reply, fauxToolCall, Number(size));
const timestamp = new Date().toISOString();
let parentId = log.entries.toString(36),
  buffer = '';
function add(id, entry) {
  if (!id.includes('-')) throw Error('Fixture suffix IDs must include a hyphen');
  buffer += JSON.stringify({ id, parentId, timestamp, ...entry }) + '\n';
  parentId = id;
}
const message = (id, m) => add(id, { type: 'message', message: m });
const fork = parentId;
message('discarded-branch', reply('discarded-branch-marker'));
parentId = fork;
add('context-edit', { type: 'context_edit', targetId: '1', replacement: null });
for (let i = 0; i < Number(retained); i++)
  add(`record-${i}`, {
    type: 'custom',
    customType: 'subagents:record',
    data: {
      id: `saved-${i}`,
      type: 'reader',
      status: 'completed',
      description: `Prior review ${i}`,
      startedAt: i + 1,
      completedAt: i + 2,
      result: `result-${i}`,
    },
  });
message('scroll-user', { role: 'user', content: 'Inspect the report', timestamp: Date.now() });
message(
  'scroll-rows',
  reply(Array.from({ length: 105 }, (_, i) => `- REPORT-LINE-${String(i).padStart(3, '0')}`).join('\n'))
);
appendFileSync(file, buffer);
console.log(JSON.stringify({ ...log, sessionBytes: statSync(file).size, retained: Number(retained), id: header.id }));
