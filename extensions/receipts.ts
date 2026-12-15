import type { CodemodeToolDetails, ExtensionAPI } from '@earendil-works/pi-coding-agent';

// A pending namespace lookup can contain a name constructed from private output.
const known = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'tool_search',
  'web_search', 'web_fetch', 'history_file', 'global_history_file', 'store_keys', 'Agent',
  'subagent_history_file', 'parent_history_file', 'get_subagent_result', 'steer_subagent', 'stop_subagent',
  'background_run', 'background_watch', 'background_read', 'background_list', 'background_cancel']);
export const safeName = (name: string) => known.has(name) ? name : 'other';

// A script can resolve even when a nested tool didn't. Report observations, not
// diagnoses: e.g. grep exiting 1 may be exactly what the caller wanted.
export default function receipts(pi: ExtensionAPI) {
  pi.on('tool_result', e => {
    if (e.toolName !== 'codemode' || e.isError || e.parentToolCallId || e.structuredContent !== undefined) return;
    const calls = (e.details as CodemodeToolDetails | undefined)?.calls;
    const header = e.content[0];
    if (!Array.isArray(calls) || !calls.length || header?.type !== 'text' || !/^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/.test(header.text)) return;

    const issues: string[] = [];
    let omitted = 0, slowest = -1, longestMs = 0;
    // Number in launch order, even when calls settle in a different order. Never
    // copy argument previews, error text or hidden results into the transcript.
    const label = (i: number) => `#${i + 1} ${safeName(calls[i].name)}`;
    for (const [i, call] of calls.entries()) {
      if (call?.status === 'error' || call?.status === 'cancelled') {
        if (issues.length < 3) issues.push(`${label(i)} ${call.status}`);
        else omitted++;
      }
      const ms = call?.durationMs;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms > longestMs) {
        slowest = i;
        longestMs = ms;
      }
    }
    if (omitted) issues.push(`+${omitted} more`);
    if (longestMs >= 5000 && calls.length > 1) issues.push(`longest ${label(slowest)} ${Math.round(longestMs)}ms`);
    if (!issues.length) return;
    // Leave everything after Output: untouched, including machine-readable JSON.
    const text = header.text.replace(' seconds', ` seconds [Nested: ${issues.join('; ')}]`);
    return { content: [{ ...header, text }, ...e.content.slice(1)] };
  });
}
