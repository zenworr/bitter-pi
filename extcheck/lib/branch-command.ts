import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// /go NAME remembers where the current branch ended and returns to the end of another.
// It uses the same navigation as /tree without drawing 60,000 rows.
export default function branches(pi: ExtensionAPI) {
  let current = 'left';
  const ends: Record<string, string> = { right: 'right-end' };
  pi.registerCommand('go', {
    async handler(name, ctx) {
      ends[current] = ctx.sessionManager.getLeafId()!;
      const { cancelled } = await ctx.navigateTree(ends[name]);
      if (cancelled) throw Error('navigation was cancelled');
      current = name;
    },
  });
}
