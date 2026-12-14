export function session(header, path = '') {
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) return null;
  if (/(?:^|\/)run-\d+\/session\.jsonl$/.test(path)) return null;
  return header.id;
}

// Pi joins stdin, all @files and the first prompt without separators. Text
// files have a newline after the opening tag; images have only optional hints.
// The CLI always resolves the path, including when importing Windows sessions.
const FILE_START = /<file name="(?:\/|[A-Za-z]:[\\/]|\\\\)[^\n]*?">(?=\n|<\/file>|\[Image[: ])/;
const SKILL_START = /^<skill name="[^"\n]+" location="[^\n]+">\nReferences are relative to [^\n]+\.\n\n/;

function quoted(prefix) {
  const line = prefix.slice(prefix.lastIndexOf('\n') + 1);
  if (/^\s*>/.test(line)) return true;
  let fence;
  for (const match of prefix.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*/gm)) {
    if (!fence) fence = match[1];
    else if (match[1].startsWith(fence) && match[0].trim() === match[1]) fence = undefined;
  }
  return fence !== undefined;
}

// Pi doesn't escape delimiters in payloads. Use the last framed close so a
// literal closing tag in a file/skill can't expose the remainder of its body.
function afterLast(text, pattern) {
  let after = -1;
  for (const end of text.matchAll(pattern)) after = end.index + end[0].length;
  return after;
}

function piUserText(input) {
  // Only strip framed harness prefixes. Quoted examples in ordinary prose are data.
  if (input.startsWith('# AGENTS.md instructions')) {
    input = input.replace(
      /^# AGENTS\.md instructions(?: for [^\n]+)?\n+\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\n*/,
      '',
    );
  }
  if (input.startsWith('<')) {
    input = input.replace(
      /^(?:<(environment_context|system-reminder|memory-context|hermes-memory|blackhole-memory)>[\s\S]*?<\/\1>\n*)+/,
      '',
    );
  }
  if (!input.includes('<file name="') && !input.startsWith('<skill name="')) return input;
  let text = input.replaceAll('\r\n', '\n');
  if (SKILL_START.test(text)) {
    const after = afterLast(text, /\n<\/skill>(?=\n\n|$)/g);
    if (after >= 0) text = text.slice(after).replace(/^\n\n/, '');
  }
  const start = FILE_START.exec(text);
  if (!start) return text;
  const before = text.slice(0, start.index);
  if (before && quoted(before)) return text;
  const after = afterLast(text, /(?:\n|">|\])<\/file>(?=\n|$)/g);
  if (after < start.index + start[0].length) return text;
  return before + text.slice(after).replace(/^\n/, '');
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export const isAgentName = (name) => /^(?:subagent-|[a-z][a-z0-9_-]*#[0-9a-f]{8}$)/i.test(name);

export function* rows(entries, full = false) {
  // Ordinary forks have parentSession too. Only exclude a generated agent name in combination.
  if (entries[0]?.parentSession) {
    const name = entries.findLast((e) => e?.type === 'session_info')?.name;
    if (isAgentName(name)) return;
  }
  const edited = new Set();
  for (const e of entries) if (e?.type === 'context_edit' && e.targetId) edited.add(e.targetId);

  for (const [index, e] of entries.entries()) {
    if (!e || edited.has(e.id)) continue;
    const { id = 'line:' + (index + 1), parentId, timestamp = entries[0]?.timestamp ?? null } = e;
    if (full && e.type === 'custom_message' && e.display) {
      const text = contentText(e.content);
      if (text) yield { id, parentId, timestamp, role: 'custom', text };
    }
    if (e.type !== 'message' || !e.message) continue;
    const { role, content } = e.message;
    if (role === 'user') {
      const text = piUserText(contentText(content));
      if (text.trim()) yield { id, parentId, timestamp, role, text };
    } else if (role === 'assistant') {
      if (typeof content === 'string' && content.trim())
        yield { id, parentId, timestamp, role, text: content };
      if (!Array.isArray(content)) continue;
      for (const [i, block] of content.entries()) {
        const key = content.length === 1 ? id : id + ':' + (i + 1);
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          yield { id: key, parentId, timestamp, role, text: block.text };
        } else if (full && block?.type === 'toolCall') {
          yield {
            id: key,
            parentId,
            timestamp,
            role: 'toolCall',
            tool: block.name,
            namespace: block.namespace,
            callId: block.id,
            arguments: block.arguments,
            argumentsError: block.argumentsError,
          };
        }
      }
    } else if (full && role === 'toolResult') {
      const { toolName, toolCallId, isError } = e.message;
      yield {
        id,
        parentId,
        timestamp,
        role,
        tool: toolName,
        callId: toolCallId,
        error: isError,
        text: contentText(content),
      };
    } else if (full && role === 'bashExecution' && !e.message.excludeFromContext) {
      const { command, output, exitCode, cancelled, truncated } = e.message;
      yield { id, parentId, timestamp, role, command, text: output, exitCode, cancelled, truncated };
    }
  }
}
