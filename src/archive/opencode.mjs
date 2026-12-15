import { DatabaseSync } from 'node:sqlite';

// Consume each rows iterator before advancing sessions: all reads share one snapshot.
export function* sessions(path, target) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  try {
    db.exec('BEGIN');
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(session)')
        .all()
        .map((row) => row.name),
    );
    const optional = (key) => (columns.has(key) ? key : `NULL AS ${key}`);
    const full = typeof target === 'string';
    const list =
      db.prepare(`SELECT id, ${optional('directory')}, ${optional('title')}, ${optional('parent_id')}
      FROM session ${full ? 'WHERE id = ?' : ''} ORDER BY time_created, id`);
    const messages = db.prepare(`SELECT id, data ->> '$.role' AS role,
      coalesce(data ->> '$.parentID', data ->> '$.parent_id') AS parentId,
      coalesce(data ->> '$.time.created', time_created) AS created
      FROM message WHERE session_id = ? AND json_type(data, '$.summary') IS NOT 'true'
      ORDER BY time_created, id`);
    // Leave reasoning, attachments and (in the archive) tool payloads in SQLite.
    const parts = db.prepare(`SELECT id, data FROM part WHERE message_id = ?
      AND data ->> '$.type' IN ('text'${full ? ", 'tool', 'tool-call', 'tool_call'" : ''})
      ORDER BY time_created, id`);
    for (const { id, directory, title, parent_id } of list.iterate(...(full ? [target] : []))) {
      // Forks also have parents. Only the combined markers identify a child agent.
      if (parent_id && / \(@[^()]+ subagent\)$/i.test(title)) continue;
      yield { id, title, cwd: directory ?? undefined, rows: rows(messages.iterate(id), parts) };
    }
  } finally {
    db.close();
  }
}

function* rows(messages, parts) {
  for (const { id, role, parentId, created } of messages) {
    if (role !== 'user' && role !== 'assistant') continue;
    const meta = { timestamp: new Date(created).toISOString(), ...(parentId && { parentId }) };
    let first = true;
    for (const part of parts.iterate(id)) {
      const p = JSON.parse(part.data);
      if (p.synthetic || p.ignored) continue;
      if (p.type === 'text') {
        if (typeof p.text !== 'string' || !p.text.trim()) continue;
        yield { id: first ? id : part.id, ...meta, role, text: p.text };
        first = false;
        continue;
      }
      const state = p.state ?? {};
      const callId = p.callID ?? p.call_id ?? part.id;
      const tool = p.tool ?? p.name;
      yield {
        id: part.id,
        ...meta,
        role: 'toolCall',
        tool,
        callId,
        arguments: p.input ?? state.input ?? state.raw,
      };
      const error = state.status === 'error' || state.error != null;
      const output = state.error ?? state.output ?? p.output;
      if (output != null || error || state.status === 'completed') {
        const text = typeof output === 'string' ? output : JSON.stringify(output);
        yield { id: `${part.id}:result`, ...meta, role: 'toolResult', tool, callId, text, error };
      }
    }
  }
}
