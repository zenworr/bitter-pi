import { writeFileSync } from 'node:fs';
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI, SessionCompactFailedEvent } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider();
  const failures: SessionCompactFailedEvent[] = [];
  const repeat = process.env.HEADLESS_REPEAT === '1';
  const compact = () => fauxAssistantMessage(fauxToolCall('session_compact', {}), { stopReason: 'toolUse' });
  let continuation: string | undefined;
  faux.setResponses([
    compact(),
    ...(repeat ? [compact()] : []),
    async ({ messages }) => {
      continuation = contentText(messages.at(-1)!.content);
      // A synchronous reply can hide print mode disposing the session at the second idle boundary.
      if (repeat) await new Promise(resolve => setTimeout(resolve, 100));
      return fauxAssistantMessage('COMPACT_FINAL_42');
    },
  ]);
  pi.registerProvider(faux.provider);

  // Only supply the summary. Pi must prepare the cut, save it and resume the session.
  let cuts = 0;
  pi.on('session_before_compact', ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
    compaction: { summary: 'Headless fixture summary ' + ++cuts, firstKeptEntryId, tokensBefore },
  }));
  pi.on('session_compact_failed', event => { failures.push(event); });
  pi.on('session_shutdown', ({ reason }, ctx) => {
    const entries = ctx.sessionManager.getEntries().filter(e =>
      e.type === 'message' ? e.message.role !== 'system' : e.type === 'custom_message' || e.type === 'compaction');
    writeFileSync('report.json', JSON.stringify({ reason, calls: faux.state.callCount, continuation, failures, entries }));
  });
}
