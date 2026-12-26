import { contentText } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Use /tree navigation, including after a restart. Identify the target by its reply.
export default function visit(pi: ExtensionAPI) {
  pi.registerCommand('visit', {
    async handler(answer, ctx) {
      const target = ctx.sessionManager.getEntries().find(e => e.type === 'message' &&
        e.message.role === 'assistant' && contentText(e.message.content) === answer);
      if (!target || (await ctx.navigateTree(target.id)).cancelled) throw Error(`Cannot visit ${answer}`);
    },
  });
}
