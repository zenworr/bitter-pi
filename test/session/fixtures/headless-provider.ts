import { writeFileSync } from 'node:fs';
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI, SessionCompactFailedEvent } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider();
  const failures: SessionCompactFailedEvent[] = [];
  const repeat = process.env.HEADLESS_REPEAT === '1';
  const scenario = process.env.HEADLESS_SCENARIO;
  const compact = () => fauxAssistantMessage(fauxToolCall('compact', {}), { stopReason: 'toolUse' });
  let continuation: string | undefined;
  const outcomes: string[] = [];
  pi.events.on('bitter-pi:session:continuation', event => { outcomes.push((event as { outcome: string }).outcome); });
  faux.setResponses([
    compact(),
    ...(repeat ? [compact()] : []),
    async ({ messages }) => {
      continuation = contentText(messages.at(-1)!.content);
      // A synchronous reply can hide print mode disposing the session at the second idle boundary.
      if (repeat) await new Promise(resolve => setTimeout(resolve, 100));
      return fauxAssistantMessage('COMPACT_FINAL_42');
    },
    async ({ messages }) => {
      continuation = contentText(messages.at(-1)!.content);
      await new Promise(resolve => setTimeout(resolve, 100));
      return fauxAssistantMessage('REVISED_FINAL_43');
    },
  ]);
  pi.registerProvider(faux.provider);

  // Only supply the summary. Pi must prepare the cut, save it and resume the session.
  let cuts = 0;
  pi.on('session_before_compact', async ({ preparation: { firstKeptEntryId, tokensBefore } }, ctx) => {
    if (scenario === 'refuse') return { cancel: true };
    // Hold the cut open until Pi has accepted the client's message.
    while (scenario === 'queue' && !ctx.hasPendingMessages()) await new Promise(resolve => setTimeout(resolve, 5));
    return { compaction: { summary: 'Headless fixture summary ' + ++cuts, firstKeptEntryId, tokensBefore } };
  });
  pi.on('session_compact', () => {
    if (scenario === 'supersede' && cuts === 2) pi.sendUserMessage('Changed my mind.');
  });
  pi.on('agent_settled', () => {
    if (scenario === 'collide' && faux.state.callCount === 1)
      pi.registerCommand('bitter-session-continue', { async handler() {} });
    if (scenario === 'revise' && faux.state.callCount === 2) pi.sendUserMessage('Please revise.');
  });
  pi.on('session_compact_failed', event => { failures.push(event); });
  pi.on('session_shutdown', ({ reason }, ctx) => {
    const entries = ctx.sessionManager.getEntries().filter(e =>
      e.type === 'message' ? e.message.role !== 'system' : e.type === 'custom_message' || e.type === 'compaction');
    writeFileSync('report.json', JSON.stringify({ reason, calls: faux.state.callCount, continuation, outcomes, failures, entries }));
  });
}
