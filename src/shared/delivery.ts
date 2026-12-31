import { randomUUID } from 'node:crypto';
import { DEFAULT_MAX_BYTES, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { renderMail } from './cards.ts';
import { notify } from './notify.ts';
import type { Inbox, Letter } from './mail.ts';

const mail = 'bitter-pi:mail';
const withdrawn = 'Process notification withdrawn.';
// Sender identity must survive Pi's conversion of custom messages to user text.
// A single long explicit message is indivisible. Completion previews are bounded.
function batch(box: Inbox, senders?: Root['senders']) {
  const items: Letter[] = [],
    lines: string[] = [];
  let left = DEFAULT_MAX_BYTES;
  for (const item of box.queued) {
    if (item.source.away) continue;
    const text = JSON.stringify(item.message);
    left -= Buffer.byteLength(text) + 1;
    if (left < 0 && items.length) break;
    lines.push(text);
    items.push(item);
  }
  // Index by row: one batch can span several invocations of the same ID.
  const names = senders && items.map(item => item.message.completion ? undefined : senders.get(item.source));
  return { items, content: lines.join('\n'), names: names?.some(Boolean) ? names : undefined };
}

type Root = { ctx: ExtensionContext; senders: WeakMap<Letter['source'], string>; moved(): boolean; drain?(signal?: AbortSignal): Promise<void> };
// Keep Pi's queue policy. A single batch joins the next request, after all
// tools (including callers of wait in Code Mode) have had first claim.
export function delivery(pi: ExtensionAPI, inbox: () => Inbox | undefined, root?: Root) {
  let busy = false,
    paused = false,
    cut = false,
    failed = false;
  let steering = 0, tools = 0, dialogs = 0, watching = false;
  let scheduled: NodeJS.Immediate | undefined;
  const dispatch = 'bitter-process-idle';
  let waiting = false;
  let offEdit: (() => void) | undefined;
  let draft: (ReturnType<typeof batch> & { key: string; before?: string | null }) | undefined;
  function releaseInput() {
    const off = offEdit;
    offEdit = undefined;
    try { off?.(); } catch { /* The host may have disposed the terminal. */ }
  }
  function propose() {
    const box = inbox();
    if (!box || draft || paused || root?.moved() || !box.first()) return;
    releaseInput();
    draft = { ...batch(box, root?.senders), key: randomUUID() };
    return { customType: mail, content: draft.content, display: true, details: { key: draft.key, names: draft.names } };
  }
  function send() {
    const message = propose();
    if (!message) return;
    try {
      // RPC abort can leave a steer in Pi's queue, even across a branch
      // change. Queue only its key. Supply the text at delivery, not before.
      if (busy) {
        message.content = '';
        message.details.names = undefined;
      }
      pi.sendMessage(message, { triggerTurn: true, deliverAs: 'steer' });
    } catch (error) {
      draft = undefined;
      paused = true;
      notify(root?.ctx, `Messages are still queued. Pi could not add them to the conversation: ${error}`);
    }
  }
  // message_end handlers run *before* persistence and may replace the message.
  // Inspect only the just-committed suffix, never a full branch projection.
  function confirm(ctx: Pick<ExtensionContext, 'sessionManager'>) {
    if (draft?.before === undefined) return;
    const sm = ctx.sessionManager;
    for (let e = sm.getLeafEntry(); e && e.id !== draft.before; e = e.parentId ? sm.getEntry(e.parentId) : undefined) {
      if (
        e.type !== 'custom_message' ||
        e.customType !== mail ||
        e.content !== draft.content ||
        (e.details as { key?: string })?.key !== draft.key
      )
        continue;
      for (const item of draft.items) item.recipient.remove(item);
      draft = undefined;
      return;
    }
    draft = undefined;
    paused = true;
  }
  // Pi reports only the outermost prompt. Exempt our viewers only while
  // focused: a question can open on top, or inline in the Jobs view.
  function monitor(open: boolean) {
    watching = open;
    if (open) schedule();
  }
  function idle() {
    scheduled = undefined;
    if (!root || busy || paused || draft || !inbox()?.first()) return;
    if (dialogs > (watching ? 1 : 0)) return;
    const { ctx } = root;
    if (!ctx.isIdle()) {
      if (!waiting && pi.getCommands().some(c => c.source === 'extension' && c.name === dispatch)) {
        waiting = true;
        pi.sendUserMessage(`/${dispatch}`, { expandPromptTemplates: true });
      }
      return;
    }
    if (ctx.hasPendingMessages() || root.moved()) return;
    try {
      if (ctx.ui.getEditorText()) {
        offEdit ??= ctx.ui.onTerminalInput(() => { schedule(); });
        return;
      }
    } catch (error) {
      notify(ctx, `Messages are still queued. Pi could not check for draft input: ${error}`);
      return;
    }
    send();
  }
  function schedule() {
    if (root && !busy && !paused && !scheduled && inbox()?.first()) scheduled = setImmediate(idle);
  }
  function reset() {
    clearImmediate(scheduled);
    scheduled = undefined;
    waiting = false;
    releaseInput();
    draft = undefined;
  }
  if (root) {
    renderMail(pi, mail, key => draft && draft.key === key ? draft : { content: withdrawn });
    const box = inbox()!;
    box.steering = () => steering > 0 && root.ctx.hasPendingMessages();
    box.wake = pending => {
      if (!pending) return releaseInput();
      paused = false;
      schedule();
    };
    pi.on('ui_prompt_start', () => {
      dialogs++;
    });
    pi.on('ui_prompt_end', () => {
      dialogs = Math.max(0, dialogs - 1);
      schedule();
    });
    // A veto emits no session_tree. Pi exposes waitForIdle only to commands,
    // which run before user input processing and add no conversation entry.
    pi.registerCommand(dispatch, {
      description: 'Internal: deliver queued messages when Pi is idle.',
      async handler(_, ctx) {
        if (!waiting) return;
        await ctx.waitForIdle();
        if (waiting && ctx.isIdle()) schedule();
        waiting = false;
      },
    });
    pi.on('session_compact', schedule);
    pi.on('session_compact_failed', schedule);
    pi.on('input', (e, ctx) => {
      // Alt+Up can withdraw a correction before a later follow-up is queued.
      if (steering && !ctx.hasPendingMessages()) steering = 0;
      if (e.source === 'extension' || e.streamingBehavior !== 'steer') return;
      // input runs before Pi accepts steering. Follow-ups share the pending flag.
      setImmediate(() => {
        if (!busy || !ctx.hasPendingMessages()) return;
        steering++;
        for (const interrupt of box.interruptible) interrupt();
      });
    });
  }
  pi.on('before_agent_start', () => {
    paused = false;
    const message = propose();
    if (message) return { message };
  });
  pi.on('agent_start', () => {
    busy = true;
    cut = failed = false;
  });
  pi.on('message_start', (_, ctx) => confirm(ctx));
  pi.on('message_end', ({ message: m }, ctx) => {
    if (m.role === 'custom' && m.customType === mail) {
      if (!draft || (m.details as { key?: string })?.key !== draft.key)
        return { message: { ...m, content: withdrawn, display: false } };
      draft.before = ctx.sessionManager.getLeafId();
      if (draft.items.some(item => !inbox()?.queued.has(item) || item.source.away)) {
        const box = inbox();
        Object.assign(draft, box ? batch(box, root?.senders) : { items: [], content: '', names: undefined });
      } else if (m.content !== '') return;
      return { message: { ...m, content: draft.content || withdrawn, details: { key: draft.key, names: draft.names } } };
    }
    if (m.role === 'user' && steering) steering--;
    if (m.role === 'assistant') {
      failed = m.stopReason === 'error' || m.stopReason === 'aborted';
      tools = m.content.filter(b => b.type === 'toolCall').length;
      cut = false;
      if (tools || failed) return;
    } else if (m.role === 'toolResult') {
      if (--tools > 0) return;
      cut = m.toolName === 'compact' && !m.isError;
    } else return;
    // Never leave a draft behind queued human input. RPC abort can keep
    // the rest of the steering queue for the next run.
    if (!cut && !paused && !ctx.signal?.aborted && !ctx.hasPendingMessages() && !inbox()?.corrections?.length) send();
  });
  pi.on('agent_end', async (_, ctx) => {
    confirm(ctx);
    if (!root || cut || failed || paused || draft || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    if (ctx.mode === 'print' || ctx.mode === 'json') {
      // Desktop extensions may be later in Pi's serial agent_end handlers.
      pi.events.emit('bitter-pi:before-drain', ctx.signal);
      await root.drain?.(ctx.signal);
    }
    if (!ctx.signal?.aborted) send();
  });
  pi.on('agent_settled', (e, ctx) => {
    confirm(ctx);
    busy = false;
    steering = 0;
    if (e.aborted || draft || failed) paused = true;
    draft = undefined;
    schedule();
  });
  // Processes resets root delivery before it closes the inbox, including on direct disposal.
  if (!root) pi.on('session_shutdown', reset);
  return { propose, schedule, reset, monitor, confirm };
}
