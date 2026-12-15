// Ask both versions of the real Jobs status channel. Exactly one must answer.
export function status(events, sessionId) {
  const replies = [];
  for (const version of ['v1', 'v2']) {
    events.emit('pi-background:status:request:' + version, {
      sessionId, respond: snapshot => replies.push(version + ':' + snapshot.quiescence),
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
