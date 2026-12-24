import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Move between saved branches without the /tree selector.
export default function branch(pi: ExtensionAPI) {
  pi.registerCommand('branch-to', { handler: async (id, ctx) => { await ctx.navigateTree(id, { summarize: false }); } });
}
