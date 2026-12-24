// A session with SIZE earlier native checkpoints. Run as: node checkpoint-session.mjs FILE SIZE
// Proportions follow an audit of real sessions: about 200 entries between cuts, 54-142 KB
// of encrypted state per cut and up to 296 cuts. All contents are synthetic.
import { createHash } from 'node:crypto';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { SessionManager } from '@earendil-works/pi-coding-agent';

const [file, size] = process.argv.slice(2), cuts = Number(size);
const header = SessionManager.inMemory(process.cwd()).getHeader();
const model = getBuiltinModel('openai', 'gpt-5.4');
const { provider, api, baseUrl, id } = model;
const route = JSON.stringify([provider, api, baseUrl, id]);
const fd = openSync(file, 'wx');
let chunk = JSON.stringify(header) + '\n', entries = 0, parentId = null, clock = Date.parse(header.timestamp) - 1e9;

function add(entry, name) {
  const id = name ?? `s${(entries++).toString(36)}`;
  chunk += JSON.stringify({ id, parentId, timestamp: new Date(clock += 1000).toISOString(), ...entry }) + '\n';
  if (chunk.length > 1 << 20) { writeFileSync(fd, chunk); chunk = ''; }
  return parentId = id;
}
const message = (m, name) => add({ type: 'message', message: { ...m, timestamp: clock } }, name);
const user = (text, name) => message({ role: 'user', content: text }, name);
const assistant = (content, name) => message({ ...fauxAssistantMessage(content, { stopReason: typeof content === 'string' ? 'stop' : 'toolUse' }), provider, api, model: id }, name);
const opaque = (name, bytes) => createHash('shake256', { outputLength: Math.ceil(bytes * 3 / 4) }).update(name).digest('base64');

// The saved format is the contract here: sessions written by earlier releases must keep working.
function cut(name, turns, bytes) {
  const prompt = `${name} request: compare the samples.`;
  user(prompt);
  for (let i = 0; i < turns; i++) {
    const call = fauxToolCall('read', { path: `samples/${name}-${i}.txt` }, { id: `${name}-${i}` });
    assistant([call]);
    message({ role: 'toolResult', toolCallId: call.id, toolName: 'read', isError: false,
      content: [{ type: 'text', text: `${name} evidence ${i}: checked. `.repeat(1 + i % 5) }] });
  }
  const firstKeptEntryId = assistant(`${name} tail.`);
  add({ type: 'compaction', summary: 'Earlier history is in a native checkpoint.', firstKeptEntryId, tokensBefore: 250_000,
    fromHook: true, details: { native: route, window: {
      users: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
      item: { type: 'compaction', id: `cmp-${name}`, encrypted_content: opaque(name, bytes) },
    } } });
}

try {
  for (let c = 0; c < cuts; c++) cut(`saved-${c}`, 60 + c * 37 % 80, 54_000 + c * 7919 % 52_000);
  // Two branches with their own last checkpoint. The session opens on the left one.
  const fork = parentId;
  cut('right', 40, 142_000);
  assistant('right ready.', 'right-end');
  parentId = fork;
  cut('left', 40, 80_000);
  assistant('left ready.', 'left-end');
  writeFileSync(fd, chunk);
} finally { closeSync(fd); }
