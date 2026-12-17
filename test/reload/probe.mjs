// Ask both fixture revisions. Exactly one listener must answer after reload.
export function status(events, sessionId) {
  const replies = [];
  for (const [version, channel] of [['v1', 'bitter-pi:jobs:status'], ['v2', 'bitter-pi:jobs:status-updated']]) {
    events.emit(channel, {
      sessionId, respond: snapshot => replies.push(version + ':' + (snapshot.busy ? 'busy' : 'idle')),
    });
  }
  return replies.join(',');
}

export default function probe(pi) {
  pi.registerCommand('probe-reload', { handler: (_, ctx) => ctx.reload() });
  pi.registerCommand('probe-status', {
    handler: async (_, ctx) => ctx.ui.notify(status(pi.events, ctx.sessionManager.getSessionId())),
  });
}
