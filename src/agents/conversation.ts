import {
  buildSessionContext, convertToLlm, copyToClipboard, serializeConversation, sessionEntryToContextMessages,
  type ContextEditEntry, type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { hints } from '../shared/activity.ts';
import { walk } from '../shared/branch.ts';
import { readSaved } from './history.ts';
import { label, line } from './ui.ts';
import type { Context, Job, RecordData } from './types.ts';

type Run = RecordData & Pick<Job, 'session'>;
type Message = ReturnType<typeof sessionEntryToContextMessages>[number];
type Item = Message | { role: 'error'; content: string } | { role: 'result'; content: string };

// Starting at the pinned tip lets us resolve the last edit before ever reading its target.
// Keep pre-compaction turns, unlike the active model context.
function* branch(manager: Context['sessionManager'], leaf: SessionEntry, session = manager.getSessionId()) {
  const edits = new Map<string, ContextEditEntry>();
  for (const entry of walk(manager, leaf)) {
    if (manager.getSessionId() !== session) return;
    if (entry.type === 'context_edit') {
      if (!edits.has(entry.targetId)) edits.set(entry.targetId, entry);
      continue;
    }
    const edit = edits.get(entry.id);
    if ((edit && !edit.replacement) || (entry.type === 'message' && !entry.message)) continue;
    // Ask Pi to project just this pair, not the entire (possibly compacted) path.
    yield* edit ? buildSessionContext([entry, { ...edit, parentId: entry.id }]).messages
      : sessionEntryToContextMessages(entry);
  }
}

function visible(m: Message) {
  if (m.role === 'bashExecution') return !m.excludeFromContext;
  if (m.role === 'branchSummary' || m.role === 'compactionSummary') return true;
  if (m.role !== 'assistant' && m.role !== 'user' && m.role !== 'toolResult' && !(m.role === 'custom' && m.display)) return false;
  if (typeof m.content === 'string') return !!m.content;
  return Array.isArray(m.content) && m.content.some(b => b?.type === 'text' && b.text || b?.type === 'toolCall' && m.role === 'assistant');
}

async function snapshot(ctx: Context, job: Run) {
  const { session, sessionFile, sessionLeaf, result, error } = job;
  let manager: Context['sessionManager'] | undefined = session?.sessionManager;
  if (!manager && sessionFile && sessionLeaf) {
    // A resumed child can have a newer tip, even on a different branch.
    manager = (await readSaved({ file: sessionFile, parent: ctx.sessionManager }, new AbortController().signal)).manager;
  }
  const leaf = session ? manager?.getLeafEntry() : sessionLeaf && manager?.getEntry(sessionLeaf);
  const fallback = !manager && session ? session.messages.slice().reverse() : [];
  const messages = leaf && manager ? branch(manager, leaf) : fallback;
  function* items(): Generator<Item> {
    if (error) yield { role: 'error', content: error };
    // Don't resurrect a removed answer via the job's cached result.
    if (!leaf && !fallback.length && result) yield { role: 'result', content: result };
    for (const message of messages) if (visible(message)) yield message;
  }
  return items();
}

function clean(text: string) {
  const head = text.slice(0, 16384);
  return stripTerminalSequences(head).toWellFormed().replace(/\r\n/g, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}]/gu, ' ')
    + (head.length < text.length ? '\n[… preview truncated]' : '');
}

function format(m: Item) {
  if (m.role === 'result' || m.role === 'error') return { role: m.role === 'error' ? 'Error' : 'Result', text: clean(m.content) };
  try {
    // Retain Pi's public text/tool-call projection and its tool-result truncation, including for copy.
    const raw = serializeConversation(convertToLlm([m]));
    const role = m.role === 'assistant' ? raw.startsWith('[Assistant tool calls]') ? 'Tool call' : 'Assistant'
      : m.role === 'toolResult' ? m.isError ? 'Tool error' : 'Tool result'
      : m.role === 'bashExecution' ? 'Shell' : m.role === 'custom' ? 'Custom'
      : m.role === 'branchSummary' ? 'Branch summary' : m.role === 'compactionSummary' ? 'Compaction' : 'User';
    return { role, text: clean(raw.replace(/^\[[^\]]+\]: /, '')) };
  } catch { return { role: 'Error', text: 'Message unavailable' }; }
}

export async function conversation(ctx: Context, job: Run): Promise<void> {
  const name = line(label(job).slice(0, 128).toWellFormed());
  if (ctx.mode === 'tui' && !job.session && job.sessionFile && job.sessionLeaf) ctx.ui.notify?.('Loading ' + name + '…', 'info');
  const source = await snapshot(ctx, job);
  if (ctx.mode !== 'tui' || !ctx.ui.custom) {
    const parts: string[] = [];
    let size = 0;
    for (const item of source) {
      if (size >= 65536 || parts.length >= 256) { parts.push('[Earlier messages omitted]'); break; }
      const { role, text } = format(item);
      parts.push(`[${role}]: ${text}`);
      size += text.length;
    }
    await ctx.ui.editor(`${name} · Conversation (snapshot, long tool results truncated, edits discarded)`, parts.reverse().join('\n\n'));
    return;
  }

  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const hint = hints(keys);
    const items: Item[] = [];
    const cache = new Map<number, { role: string; text: string; rows: string[] }>();
    let index = 0, scroll = 0, width = 0, height = 0, page = 1, last = 0;
    let frame: string[] | undefined, notice = '', disposed = false, copying = false;

    function at(i: number) {
      while (i >= items.length) {
        const next = source.next();
        if (next.done) return;
        items.push(next.value);
      }
      return items[i];
    }
    function block(i: number) {
      let value = cache.get(i);
      if (!value) {
        const message = format(items[i]);
        value = { ...message, rows: wrapTextWithAnsi(message.text, Math.max(2, width - 2)) };
        if (cache.size >= 24) cache.delete(cache.keys().next().value!);
        cache.set(i, value);
      }
      return value;
    }
    function paint() {
      frame = undefined;
      tui.requestRender();
    }
    async function copy() {
      if (copying || !at(index)) return;
      copying = true;
      const selected = index;
      try {
        const { text } = block(index);
        await copyToClipboard(text);
        notice = /(?:preview|characters) truncated\]/.test(text) ? 'Copied (truncated)' : 'Copied preview';
      }
      catch { notice = 'Copy unavailable'; }
      copying = false;
      if (selected !== index) notice = '';
      if (!disposed) paint();
    }
    return {
      dispose() { disposed = true; },
      invalidate() { frame = undefined; },
      render(w) {
        const h = Math.min(38, tui.terminal.rows || 24);
        if (frame && width === w && height === h) return frame;
        if (width !== w) cache.clear();
        width = w;
        height = h;
        const padded = h >= 8;
        page = Math.max(1, h - (padded ? 5 : 3));
        const body: string[] = [];
        // The marked message is the copy target. Fill the space above it with earlier context.
        for (let i = index; body.length < page && at(i); i++) {
          const { role, rows } = block(i), selected = i === index;
          const room = page - body.length;
          if (selected) {
            last = Math.max(0, rows.length - page);
            scroll = Math.min(scroll, last);
          }
          const start = selected ? scroll : Math.max(0, rows.length - room);
          const range = start || rows.length > room ? `  ${start + 1}–${Math.min(start + room, rows.length)}/${rows.length}` : '';
          const color = role.endsWith('error') || role === 'Error' ? 'error' : selected ? 'accent' : 'muted';
          body.unshift(theme.fg(color, (selected ? '› ' : '  ') + theme.bold(role)) + theme.fg('dim', range),
            ...rows.slice(start, start + room).map(row => '  ' + theme.fg(selected ? 'text' : 'muted', row)));
        }
        if (!body.length) body.push(theme.fg('muted', 'No visible messages'));
        const position = index ? `${index} back` : 'latest';
        const title = theme.bold(theme.fg('accent', name)) + theme.fg('muted', ' · Conversation snapshot')
          + (items.length ? theme.fg('dim', `  ${position}`) : '');
        const help = w >= 64 ? '↑↓ scroll  ←→ message  PgUp/Dn page  Home/End  c copy  Esc close'
          : w >= 37 ? '↑↓ scroll  ←→ message  c copy  Esc' : '↑↓  ←→  c copy  Esc';
        if (h >= 4) body.unshift(title);
        if (h >= 3) body.push(theme.fg('dim', notice || hint(help)));
        if (padded) { body.unshift(''); body.push(''); }
        frame = body.slice(-h).map(row => truncateToWidth(row, w, '…'));
        return frame;
      },
      handleInput(data) {
        if (disposed || isKeyRelease(data)) return;
        if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'q')) return done();
        if (matchesKey(data, 'c')) return void copy();
        const delta = keys.matches(data, 'tui.select.up') ? -1 : keys.matches(data, 'tui.select.down') ? 1
          : keys.matches(data, 'tui.select.pageUp') ? -page : keys.matches(data, 'tui.select.pageDown') ? page : 0;
        if (matchesKey(data, 'home')) {
          while (at(index + 1)) index++;
          scroll = 0;
        } else if (matchesKey(data, 'end')) {
          index = 0; scroll = Infinity;
        } else if (delta && (delta < 0 ? scroll > 0 : scroll < last)) {
          scroll = Math.max(0, Math.min(last, scroll + delta));
        } else {
          const step = delta < 0 || keys.matches(data, 'tui.editor.cursorLeft') ? 1 : delta > 0 || keys.matches(data, 'tui.editor.cursorRight') ? -1 : 0;
          if (!step || !at(index + step)) return;
          index += step;
          if (Math.abs(delta) === page) {
            let room = page - block(index).rows.length;
            while (room >= 2 && at(index + step) && block(index + step).rows.length < room) {
              index += step;
              room -= block(index).rows.length + 1;
            }
          }
          scroll = delta < 0 ? Infinity : 0;
        }
        notice = '';
        paint();
      },
    };
  }, { overlay: true, overlayOptions: { width: '100%' } });
}
