import { writeFileSync } from 'node:fs';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';

const session = SessionManager.inMemory(process.cwd());
const user = content => session.appendMessage({ role: 'user', content, timestamp: Date.now() });
function answer(text, input) {
  const message = fauxAssistantMessage(text);
  const usage = { ...message.usage, input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input };
  usage.cost = { ...usage.cost, input: input / 8000, total: input / 8000 };
  session.appendMessage({ ...message, usage });
  return usage;
}

const root = user('Archived task Z71');
const sibling = answer('Discarded answer', 1000);
session.appendUsage('subagent', 'child', 'model', sibling);
session.appendCompaction('Discarded summary', null, 9000);
session.branch(root);
answer('Original finding', 2000);
writeFileSync(process.argv[2], [session.getHeader(), ...session.getEntries()].map(e => JSON.stringify(e)).join('\n') + '\n');
