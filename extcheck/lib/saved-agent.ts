import type { ExtensionAPI, SessionManager } from '@earendil-works/pi-coding-agent';

export default function savedAgent(pi: ExtensionAPI) {
  // Simulate an uncertain write: the charge reached disk before the error.
  pi.on('session_start', (_, ctx) => {
    const manager = ctx.sessionManager as SessionManager, append = manager.appendUsage.bind(manager);
    manager.appendUsage = (...args) => {
      const entry = append(...args);
      if (args[0] === 'subagent') {
        manager.appendUsage = append;
        throw Error('uncertain cost write');
      }
      return entry;
    };
  });
  pi.registerCommand('fork-at-tip', {
    async handler(_, ctx) { await ctx.fork(ctx.sessionManager.getLeafId()!, { position: 'at' }); },
  });
}
