import { writeFileSync } from 'node:fs';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';

// Two answers to the same question. Only the second is on the current branch.
const session = SessionManager.inMemory(process.cwd());
session.appendContextEdit(session.appendMessage({ role: 'user', content: 'removed revision', timestamp: Date.now() }), null);
const question = session.appendMessage({ role: 'user', content: 'Which revision?', timestamp: Date.now() });
session.appendMessage(fauxAssistantMessage('discarded revision'));
session.appendCustomEntry('codemode-store', { set: { sibling: true }, delete: [] });
session.branch(question);
session.appendMessage(fauxAssistantMessage('selected revision'));
writeFileSync(process.argv[2], [session.getHeader(), ...session.getEntries()].map(row => JSON.stringify(row) + '\n').join(''));
