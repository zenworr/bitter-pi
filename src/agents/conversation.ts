import {
  buildSessionContext, convertToLlm, copyToClipboard, serializeConversation, sessionEntryToContextMessages,
  type ContextEditEntry, type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { ToolCall } from '@earendil-works/pi-ai';
import { isKeyRelease, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { hints } from '../shared/activity.ts';
import { walk } from '../shared/branch.ts';
import { matchesSavedLeaf, readSaved, savedPolicy } from './history.ts';
import { active } from './records.ts';
import { builtins } from './profiles.ts';
import { label, line, role } from './roster.ts';
import type { Context, Job, RecordData } from './types.ts';

type Run = RecordData & Partial<Pick<Job, 'session' | 'settled' | 'abandoned'>>;
type Message = ReturnType<typeof sessionEntryToContextMessages>[number];
type Item = Message | { role: 'error'; content: string } | { role: 'result'; content: string };

type Output = Extract<Message, { role: 'toolResult' }>;
type Tool = { role: 'tool'; request?: Extract<Message, { role: 'assistant' }> & { content: [ToolCall] }; output?: Output; waiting?: boolean };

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
    if (entry.type === 'message' && !entry.message) continue;
    // Changed calls or missing results invalidate the original batch positions.
    if (edit && entry.type === 'message' && (entry.message.role === 'assistant' || (entry.message.role === 'toolResult' && !edit.replacement))) yield null;
    if (edit && !edit.replacement) {
      // A deleted turn still separates batches that may have reused a tool ID.
      if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'user'))
        yield { ...entry.message, content: [] };
      continue;
    }
    // Ask Pi to project just this pair, not the entire (possibly compacted) path.
    yield* edit ? buildSessionContext([entry, { ...edit, parentId: entry.id }]).messages
      : sessionEntryToContextMessages(entry);
  }
}

function visible(m: Item) {
  if (m.role === 'error' || m.role === 'result') return true;
  if (m.role === 'bashExecution') return !m.excludeFromContext;
  if (m.role === 'branchSummary' || m.role === 'compactionSummary') return true;
  if (m.role !== 'assistant' && m.role !== 'user' && m.role !== 'toolResult' && !(m.role === 'custom' && m.display)) return false;
  if (typeof m.content === 'string') return !!m.content;
  return Array.isArray(m.content) && m.content.some(b => b?.type === 'text' && b.text || b?.type === 'toolCall' && m.role === 'assistant');
}

function snapshot({ session, result, error }: Run, manager?: Context['sessionManager'], leaf?: SessionEntry) {
  const fallback = !manager && session ? session.messages.slice().reverse() : [];
  const messages = leaf && manager ? branch(manager, leaf) : fallback;
  function* items(): Generator<Item | null> {
    if (error) yield { role: 'error', content: error };
    // Don't resurrect a removed answer via the job's cached result.
    if (!leaf && !fallback.length && result) yield { role: 'result', content: result };
    yield* messages;
  }
  return items();
}

// Pi emits results in call order even for parallel execution. An intact live
// prefix can therefore distinguish repeated (including empty) provider IDs.
function pair(calls: Tool[], outputs: Output[], current: boolean, edited: boolean) {
  if (!calls.length) return outputs;
  const matches = (row: Tool, out: Output) => {
    const call = row.request!.content[0];
    return typeof call.id === 'string' && call.id === out.toolCallId && call.name === out.toolName;
  };
  // Both lists are newest first, so unfinished calls precede the results.
  const offset = calls.length - outputs.length;
  if (!edited && (offset === 0 || current && offset > 0) && outputs.every((out, i) => matches(calls[i + offset], out))) {
    calls.forEach((row, i) => { if (i < offset) row.waiting = true; else row.output = outputs[i - offset]; });
    return [];
  }
  // In incomplete, edited or out-of-order batches, require a unique match.
  const byCall = Map.groupBy(calls, row => {
    const { id, name } = row.request!.content[0];
    return JSON.stringify([id, name]);
  });
  const key = (out: Output) => JSON.stringify([out.toolCallId, out.toolName]);
  const byResult = Map.groupBy(outputs, key);
  return outputs.filter(out => {
    const id = key(out), rows = byCall.get(id);
    if (rows?.length !== 1 || byResult.get(id)!.length !== 1 || !matches(rows[0], out)) return true;
    rows[0].output = out;
    return false;
  });
}

// Walk newest first, holding only the results of one parallel batch. Keep prose
// in place, even when it shares an assistant message with multiple calls.
function* fold(source: Iterable<Item | null>, current: boolean): Generator<Item | Tool> {
  let pending: Output[] = [], edited = false;
  function* orphans(): Generator<Tool> {
    for (const output of pending) yield { role: 'tool', output };
    pending = []; edited = false;
  }
  for (const m of source) {
    if (!m) { edited = true; continue; }
    if (m.role === 'toolResult') {
      pending.push(m);
    } else if (m.role === 'assistant' && Array.isArray(m.content)) {
      const rows: (Item | Tool)[] = [], calls: Tool[] = [];
      let end = m.content.length;
      for (let i = end - 1; i >= -1; i--) {
        const block = m.content[i];
        if (i >= 0 && block?.type !== 'toolCall') continue;
        if (end > i + 1) {
          const prose = { ...m, content: m.content.slice(i + 1, end) };
          if (visible(prose)) rows.push(prose);
        }
        if (block?.type === 'toolCall') {
          const row: Tool = { role: 'tool', request: { ...m, content: [block] } };
          rows.push(row); calls.push(row);
        }
        end = i;
      }
      pending = pair(calls, pending, current && !['error', 'aborted', 'length'].includes(m.stopReason), edited);
      current = false;
      yield* orphans();
      yield* rows;
    } else {
      current = false;
      if (m.role === 'user' || m.role === 'assistant') yield* orphans();
      if (visible(m)) yield m;
    }
  }
  yield* orphans();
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
      : m.role === 'bashExecution' ? 'Shell' : m.role === 'custom' ? 'Extension message'
      : m.role === 'branchSummary' ? 'Branch summary' : m.role === 'compactionSummary' ? 'Compaction summary' : 'User';
    return { role, text: clean(raw.replace(/^\[[^\]]+\]: /, '')) };
  } catch { return { role: 'Error', text: 'This message could not be displayed' }; }
}

function preview({ request, output }: Tool) {
  const args = request && format(request).text;
  const result = output && (format(output).text || 'No text output');
  return { role: output?.isError ? 'Tool error' : 'Tool result', text: [args, result].filter(Boolean).join('\n') };
}

// Bound work before stripping, then discard any cut hyperlink or escape tail
// within this field, before composing it with the other parts of the row.
function short(value: unknown) {
  if (typeof value !== 'string') return '';
  const text = stripTerminalSequences(value.slice(0, 256)).replace(/(?:\x1b(?:[\]P^_X][^]*|\[[0-?]*)?|[\x90\x98\x9d-\x9f][^]*)$/u, '');
  return line(text.toWellFormed()).trim();
}

function toolLine({ request, output, waiting }: Tool, width: number, expanded: boolean) {
  const call = request?.content[0], args = call?.arguments;
  const detail = call?.name === 'job_run' ? args?.label : call?.name === 'bash' ? args?.command
    : args?.pattern ?? args?.path ?? args?.query ?? args?.description ?? args?.label ?? args?.url ?? args?.id;
  const name = short(call?.name ?? output?.toolName ?? 'Tool');
  const offset = call?.name === 'read' && typeof args?.offset === 'number' ? ':' + args.offset : '';
  const title = name + (typeof detail === 'string' ? '  ' + short(detail) + offset : '');
  const status = output?.isError ? '✗' : output?.isError === false ? '✓' : waiting ? '…' : '?';
  // Extension and validation errors can echo private arguments.
  const error = !expanded && output?.isError && builtins.includes(output.toolName) && Array.isArray(output.content)
    && output.content.find(b => b?.type === 'text')?.text;
  const first = typeof error === 'string' && short(error.slice(0, 256).trim().split(/[\r\n]/, 1)[0]);
  const excerpt = first && !/^(Validation failed for tool |Invalid arguments for tool |Rejected\b|Failed:)| failed validation$/.test(first) && first;
  const room = Math.max(0, width - 6);
  const reason = expanded && waiting && room >= 20 ? ' · No result yet'
    : excerpt && room >= 20 ? ' · ' + truncateToWidth(excerpt, Math.floor(room / 2), '…') : '';
  return status + ' ' + truncateToWidth(title, room - visibleWidth(reason), '…') + reason + (expanded ? ' ▾' : ' ▸');
}

export async function conversation(ctx: Context, job: Run, monitor?: (on: boolean) => void): Promise<void> {
  const name = line(label(job).slice(0, 128).toWellFormed());
  const running = () => active(job) || job.settled === false || !!job.abandoned;
  let live = running();
  const { sessionFile, sessionLeaf } = job;
  let manager: Context['sessionManager'] | undefined = job.session?.sessionManager;
  const tip = () => !live && job.sessionLeaf ? manager?.getEntry(job.sessionLeaf) : manager?.getLeafEntry();
  let leaf = tip();
  if (!manager && sessionFile && sessionLeaf) {
    if (ctx.mode === 'tui') ctx.ui.notify('Loading ' + name + '…', 'info');
    const saved = await readSaved({ file: sessionFile, parent: ctx.sessionManager }, new AbortController().signal);
    manager = saved.manager;
    // Only interrupted recovery can follow the tip instead of the recorded snapshot.
    leaf = savedPolicy(job) === 'interrupted' && matchesSavedLeaf(saved, sessionLeaf, ctx.sessionManager.getSessionFile())
      ? saved.leaf : manager.getEntry(sessionLeaf);
  }
  if (ctx.mode !== 'tui') {
    const parts: string[] = [];
    let size = 0;
    for (const item of snapshot(job, manager, leaf)) {
      if (!item || !visible(item)) continue;
      if (size >= 65536 || parts.length >= 256) { parts.push('[Earlier messages omitted]'); break; }
      const { role, text } = format(item);
      parts.push(`[${role}]: ${text}`);
      size += text.length;
    }
    await ctx.ui.editor(`${name} · Conversation · snapshot · edits not saved · long tool results truncated`, parts.reverse().join('\n\n'));
    return;
  }

  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const hint = hints(keys);
    const profile = role(job);
    let following = true, newest = leaf, error = job.error, result = job.result;
    let off: (() => void) | undefined;
    let current = job.status === 'running';
    // A resumed job can still be pointing at the previous invocation's final entry.
    const project = () => fold(snapshot(job, manager, leaf), current && (!job.sessionLeaf || job.sessionLeaf !== leaf?.id));
    let source = project(), expanded = false;
    const items: (Item | Tool)[] = [];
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
        const item = items[i];
        const message = item.role === 'tool' ? preview(item) : format(item);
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
      const selected = items[index];
      try {
        const { text } = block(index);
        await copyToClipboard(text);
        notice = /(?:preview|characters) truncated\]/.test(text) ? 'Copied shortened message' : 'Message copied';
      }
      catch { notice = 'Could not copy to clipboard'; }
      copying = false;
      if (selected !== items[index]) notice = '';
      if (!disposed) paint();
    }
    return {
      set focused(on: boolean) { monitor?.(on); },
      dispose() { disposed = true; off?.(); },
      invalidate() { frame = undefined; },
      render(w) {
        const h = Math.min(38, tui.terminal.rows || 24);
        if (live) {
          live = running();
          if (job.session?.sessionManager) {
            manager = job.session.sessionManager;
            newest = tip();
            // There need not be a widget clock. Redraw on completed messages, not token deltas.
            if (live) off ??= job.session.subscribe(event => {
              if (following && (event.type === 'message_end' || event.type === 'entry_appended' || event.type === 'compaction_end'))
                tui.requestRender();
            });
          }
          if (!live) {
            off?.(); off = undefined;
            if (following) frame = undefined;
          }
        }
        const changed = leaf !== newest || error !== job.error || result !== job.result || current !== (job.status === 'running');
        if (following && changed) {
          leaf = newest; error = job.error; result = job.result;
          current = job.status === 'running';
          source = project();
          items.length = last = 0;
          if (scroll !== Infinity) scroll = 0; // End targets the bottom of the new preview.
          notice = '';
          cache.clear();
          frame = undefined;
        }
        if (frame && width === w && height === h) return frame;
        if (width !== w) cache.clear();
        width = w;
        height = h;
        const padded = h >= 8;
        page = Math.max(1, h - (padded ? 5 : 3));
        const body: string[] = [];
        // The marked message is the copy target. Fill the space above it with earlier context.
        for (let i = index; body.length <= page && at(i); i++) {
          const item = items[i], selected = i === index;
          const prefix = selected ? '› ' : '  ';
          if (item.role === 'tool' && !(selected && expanded)) {
            if (selected) scroll = last = 0;
            const color = item.output?.isError ? 'error' : selected ? 'accent' : 'muted';
            body.unshift(theme.fg(color, prefix + toolLine(item, w, false)));
            continue;
          }
          const room = page - body.length;
          if (!room) break; // Only a folded tool fits in the final row.
          const { role, rows } = block(i);
          if (selected) {
            last = Math.max(0, rows.length - page);
            scroll = Math.min(scroll, last);
          }
          const start = selected ? scroll : Math.max(0, rows.length - room);
          const range = start || rows.length > room ? `  ${start + 1}–${Math.min(start + room, rows.length)}/${rows.length}` : '';
          const color = role.endsWith('error') || role === 'Error' ? 'error' : selected ? 'accent' : 'muted';
          const title = item.role === 'tool' ? toolLine(item, w - range.length, true) : role;
          body.unshift(theme.fg(color, prefix + theme.bold(title)) + theme.fg('dim', range),
            ...rows.slice(start, start + room).map(row => '  ' + theme.fg(selected ? 'text' : 'muted', row)));
        }
        if (!body.length) body.push(theme.fg('muted', live && !leaf ? 'No messages yet' : 'No visible messages'));
        const paused = !following && (live || changed);
        const position = paused ? w >= 28 ? 'View paused · End for latest' : w >= 17 ? 'View paused · End' : w >= 14 ? 'End for latest' : 'End'
          : live ? 'Following' : index ? `${index} from latest` : 'latest';
        const heading = live ? ' · Conversation' : ' · Conversation snapshot';
        const room = w - position.length - 2;
        const suffix = profile && visibleWidth(name + ' · ' + profile + heading) <= room ? ' · ' + profile + heading : heading;
        const title = (room > 2 ? truncateToWidth(theme.bold(theme.fg('accent', name)) + theme.fg('muted', suffix), room, '…') + '  ' : '')
          + theme.fg(paused ? 'accent' : 'dim', position);
        const toggle = items[index]?.role === 'tool' ? expanded ? 'Enter close  ' : 'Enter open  ' : '';
        const space = w - toggle.length;
        const help = !items.length ? 'Esc back' : toggle + (space >= 64 ? '↑↓ scroll  ←→ message  PgUp/Dn page  Home/End  c copy  Esc back'
          : space >= 37 ? '↑↓ scroll  ←→ message  c copy  Esc' : space >= 19 ? '↑↓  ←→  c copy  Esc' : '↑↓ c Esc');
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
        if (keys.matches(data, 'tui.select.confirm') && items[index]?.role === 'tool') {
          expanded = !expanded;
          following = false;
          scroll = last = 0;
        } else if (matchesKey(data, 'home')) {
          expanded = false;
          while (at(index + 1)) index++;
          scroll = 0;
          following = false;
        } else if (matchesKey(data, 'end')) {
          expanded = false; index = 0; scroll = Infinity; following = true;
        } else if (delta && (delta < 0 ? scroll > 0 : scroll < last)) {
          scroll = Math.max(0, Math.min(last, scroll + delta));
          following = false;
        } else {
          const step = delta < 0 || keys.matches(data, 'tui.editor.cursorLeft') ? 1 : delta > 0 || keys.matches(data, 'tui.editor.cursorRight') ? -1 : 0;
          if (!step || !at(index + step)) return;
          expanded = false;
          index += step;
          if (Math.abs(delta) === page) {
            const size = (i: number) => items[i].role === 'tool' ? 1 : block(i).rows.length + 1;
            let room = page + 1 - size(index);
            while (room > 0 && at(index + step) && size(index + step) <= room) {
              index += step;
              room -= size(index);
            }
          }
          scroll = delta < 0 ? Infinity : 0;
          following = index === 0;
        }
        notice = '';
        paint();
      },
    };
  }, { overlay: true, overlayOptions: { width: '100%' } });
}
