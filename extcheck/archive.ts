import { latest } from './lib/turn.ts';
// Exercise the registered tool and worker. The live Pi session changes on every
// turn, so exclude it and change a different project's saved session ourselves.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const timestamp = '2026-03-01T12:00:00Z';
const lines = (...records: object[]) => records.map(r => JSON.stringify({ timestamp, ...r }) + '\n').join('');
const header = (id: string) => ({ type: 'session', id });
const user = (id: string, content: string) => ({ type: 'message', id, message: { role: 'user', content } });
const peer = { timestamp, session: 'remote:pi:notes', source: 'pi', id: 'p', role: 'user', text: 'Imported note' };
const paths: string[] = [];
let snapshot: string;

export default {
  session: 0,
  pi: { env: {
    PI_CODING_AGENT_SESSION_DIR: '', CLAUDE_CONFIG_DIR: '$PROJECT/claude', CODEX_HOME: '$PROJECT/codex',
    XDG_CONFIG_HOME: '.', XDG_CACHE_HOME: 'cache', XDG_DATA_HOME: '$PROJECT/data',
  } },
  files: () => ({
    'project/claude/projects/demo/chat.jsonl': lines(
      { type: 'queue-operation', sessionId: 'chat' },
      { uuid: 'b', cwd: '/demo', type: 'user', message: { role: 'user', content: 'Claude question' } },
      { uuid: 'a', cwd: '/demo/src', type: 'assistant', message: { role: 'assistant', content: [
        { type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'tool', name: 'Read', input: { path: 'a' } },
      ] } },
      { uuid: 'r', cwd: '/demo/src', type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool', content: 'Found' },
      ] } }),
    'project/codex/archived_sessions/old.jsonl': lines({ type: 'session_meta', payload: { id: 'old' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Archived by Codex' } }),
    'project/codex/sessions/log.jsonl': lines({ type: 'session_meta', payload: { id: 'log' } },
      { type: 'response_item', payload: { id: 'd', type: 'message', role: 'assistant', content: 'Codex answer' } }),
    'project/codex/sessions/hidden.jsonl': lines({ type: 'session_meta', payload: { id: 'hidden' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'ID excluded' } }),
    'project/cache/pi-global-memory/peer.jsonl': lines(peer),
    'project/pi-global-memory/exclude.json': '{}',
  }),
  model({ messages, turn, sessionId, tools }, t) {
    const host = hostname();
    if (turn === 1) {
      t.check(tools.find(tool => tool.name === 'archive')?.description.includes('not archived_sessions/'),
        'missing Codex archive scope');
      writeFileSync(`${t.project}/pi-global-memory/exclude.json`, JSON.stringify({
        sessions: [`${host}:pi:${sessionId}`, 'codex:hidden'], labels: ['private'],
      }));
      return t.call('archive', {});
    }
    const last = latest(messages), text = contentText(last.content);
    assert.equal(last.toolName, 'archive');
    if (turn === 4) {
      assert(last.isError && /Session not found/i.test(text), 'excluded session must not expand');
      appendFileSync(`${t.home}/agent/sessions/other/notes.jsonl`, lines(
        { type: 'context_edit', id: 'e', targetId: 'q' }, user('new', 'Updated note')));
      return t.call('archive', {});
    }
    if (turn === 7) {
      assert(last.isError && /only available on the original host/i.test(text), 'peer excerpts are not local transcripts');
      return t.call('archive', { session: `${host}:opencode:chat` });
    }
    const { path, count } = JSON.parse(text);
    paths.push(path);
    assert.equal(statSync(path).mode & 0o222, 0, 'writable archive');
    const data = readFileSync(path, 'utf8');
    const rows = data.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(count, rows.length);
    const open = { timestamp: new Date(timestamp).toISOString(), session: `${host}:opencode:chat`,
      source: 'opencode', cwd: '/tmp', role: 'assistant', text: 'OpenCode answer' };
    const replies = [{ ...open, id: 'm' }, { ...open, id: 'n', stopReason: 'aborted' }];
    if (turn === 8) {
      assert.deepEqual(rows, replies, 'OpenCode detail must distinguish an aborted answer');
      return t.call('archive', { session: `${host}:claude:chat` });
    }
    const claude = { timestamp, session: `${host}:claude:chat`, source: 'claude', cwd: '/demo/src' };
    const prose = [
      { ...claude, cwd: '/demo', id: 'b', role: 'user', text: 'Claude question' },
      { ...claude, id: 'a:1', role: 'assistant', text: 'Checking' },
    ];
    if (turn === 9) {
      assert.deepEqual(rows, [...prose,
        { ...claude, id: 'a:2', role: 'toolCall', tool: 'Read', callId: 'tool', arguments: { path: 'a' } },
        { ...claude, id: 'r', role: 'toolResult', tool: 'Read', callId: 'tool', error: false, text: 'Found' },
      ], 'Claude detail lost message directories');
      return t.reply('Archive verified.');
    }
    const pi = { timestamp, session: `${host}:pi:notes`, source: 'pi' };
    const question = { ...pi, id: 'q', role: 'user', text: 'Which file?' };
    const answer = { ...pi, id: 'a:1', role: 'assistant', text: 'Résumé' };
    const replacement = { ...pi, id: 'new', role: 'user', text: 'Updated note' };
    const draft = { ...pi, id: 'd', parentId: 'q', role: 'assistant', text: 'Use draft.md' };
    const final = { ...pi, id: 'f', parentId: 'q', role: 'assistant', text: 'Use final.md' };
    const first = { ...pi, id: 'yes1', parentId: 'm1', role: 'user', text: 'Approved' };
    const second = { ...pi, id: 'yes2', parentId: 'm2', role: 'user', text: 'Approved' };
    if (turn === 3 || turn === 6) {
      const parent = turn === 3 ? {} : { visibleParentId: null };
      assert.deepEqual(rows, [...(turn === 3 ? [question] : []), answer,
        { ...pi, id: 'a:2', visibleParentId: 'a:1', role: 'toolCall', tool: 'read', callId: 'c', arguments: { path: 'note.md' } },
        { ...pi, id: 'r', role: 'toolResult', tool: 'read', callId: 'c', text: 'Draft' },
        { ...pi, id: 'update', role: 'custom', text: 'Use staging instead' },
        { ...pi, id: 'cut', role: 'compaction', method: 'text', tokensBefore: 300 },
        { ...draft, ...parent }, { ...final, ...parent },
        { ...first, visibleParentId: 'd' }, { ...second, visibleParentId: 'f' },
        ...(turn === 6 ? [replacement] : []),
      ], 'unexpected Pi detail or missing visible correction or branch link');
      return t.call('archive', { session: turn === 3 ? `${host}:pi:locked` : peer.session }, { mayFail: true });
    }
    // Compare whole rows, independent of source enumeration order. The refresh
    // must retract the edited text even though the row count hasn't changed.
    const expected = [peer, answer, draft, final, first, second, turn === 2 ? question : replacement,
      ...replies,
      ...prose,
      { timestamp, session: `${host}:codex:log`, source: 'codex', id: 'd', role: 'assistant', text: 'Codex answer' },
    ];
    assert.deepEqual(new Set(rows.filter(row => row.source === 'opencode')), new Set(replies),
      'archive must distinguish an aborted answer');
    assert.deepEqual(rows.filter(row => row.source === 'claude'), prose, 'Claude search lost message directories');
    assert.deepEqual(new Set(rows), new Set(expected));
    assert.equal(count, expected.length);
    if (turn === 2) {
      snapshot = data;
      return t.call('archive', { session: rows.find(row => row.text === question.text).session });
    }
    assert.equal(readFileSync(paths[0], 'utf8'), snapshot, 'first snapshot changed during refresh');
    return t.call('archive', { session: pi.session });
  },
  async run(t) {
    const data = `${t.project}/data/opencode`;
    mkdirSync(data, { recursive: true });
    const db = new DatabaseSync(`${data}/opencode.db`);
    try {
      db.exec(`CREATE TABLE session (id, parent_id, title, directory, time_created);
        CREATE TABLE message (id, session_id, data, time_created);
        CREATE TABLE part (id, message_id, data, time_created);
        INSERT INTO session VALUES ('chat', NULL, 'OpenCode', '/tmp', 0);
        INSERT INTO message VALUES ('m', 'chat', '{"role":"assistant"}', ${Date.parse(timestamp)}),
          ('n', 'chat', '{"role":"assistant","error":{"name":"MessageAbortedError"}}', ${Date.parse(timestamp)});
        INSERT INTO part VALUES ('p', 'm', '{"type":"text","text":"OpenCode answer"}', 1),
          ('r', 'n', '{"type":"text","text":"OpenCode answer"}', 1),
          ('q', 'm', '{"type":"text","synthetic":true,"text":"Not prose"}', 2);`);
    } finally { db.close(); }
    const dir = `${t.home}/agent/sessions/other`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/notes.jsonl`, lines(header('notes'), user('q', 'Which file?'),
      { type: 'message', id: 'a', message: { role: 'assistant', content: [
        { type: 'text', text: 'Résumé' }, { type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'note.md' } },
      ] } },
      { type: 'message', id: 'r', message: { role: 'toolResult', toolCallId: 'c', toolName: 'read', content: 'Draft',
        nestedCalls: { complete: true, calls: [{ id: 'c/1', name: 'read', arguments: { path: 'private' }, status: 'ok' }] } } },
      { type: 'message', id: 'update', message: { role: 'custom', display: true, content: 'Use staging instead' } },
      { type: 'message', id: 'hidden', message: { role: 'custom', display: false, content: 'Hidden note' } },
      { type: 'compaction', id: 'cut', tokensBefore: 300, summary: 'Hidden checkpoint' },
      // Same approvals, different branches. Only the omitted model changes link them to the proposals.
      { type: 'message', id: 'd', parentId: 'q', message: { role: 'assistant', content: 'Use draft.md' } },
      { type: 'message', id: 'f', parentId: 'q', message: { role: 'assistant', content: 'Use final.md' } },
      { type: 'model_change', id: 'm1', parentId: 'd', provider: 'demo', modelId: 'one' },
      { ...user('yes1', 'Approved'), parentId: 'm1' },
      { type: 'model_change', id: 'm2', parentId: 'f', provider: 'demo', modelId: 'two' },
      { ...user('yes2', 'Approved'), parentId: 'm2' }));
    writeFileSync(`${dir}/private.jsonl`, lines(header('locked'), user('x', 'Label excluded'),
      { type: 'session_info', name: '  Private  ' }));
    await t.prompt('Check the saved notes.');
    await t.sees(/XDG_CONFIG_HOME is relative/);
    await t.sees(/XDG_CACHE_HOME is relative/);
    t.check(paths.length === 6 && !paths.some(existsSync), 'expected six exports, all expired after the run');
  },
} satisfies Scenario;
