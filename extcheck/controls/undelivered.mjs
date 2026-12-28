export default [
  {
    breaks: 'non-delivery cannot reach a sender that resumed after a failure',
    file: 'src/shared/mail.ts',
    from: 'const { source, replyTo } = item;',
    to: 'const { source } = item, replyTo = source.box;',
    expect: /peer did not learn that its message was discarded/,
  },
  {
    breaks: 'an explicit stop discards mail silently',
    file: 'src/shared/mail.ts',
    from: "item.box?.reject(item, 'stopped');",
    to: '',
    expect: /did not learn that its message was discarded/,
  },
  {
    breaks: 'a non-delivery notice omits when the message was sent',
    file: 'src/shared/mail.ts',
    from: 'undelivered: { timestamp: item.message.timestamp, reason }',
    to: 'undelivered: { timestamp: Date.now(), reason }',
    expect: /did not learn that its message was discarded/,
  },
  {
    breaks: 'stopping a failed lead leaves its workers running',
    file: 'src/shared/mail.ts',
    from: 'if (line.done && !line.box?.parked) {',
    to: 'if (line.done) {',
    expect: /stopping the failed lead left its worker running/,
  },
  {
    breaks: 'a lead stopped after failing loses its workers’ results',
    file: 'src/agents/agents.ts',
    from: 'if (live?.survivors) {',
    to: 'if (live?.survivors && !live.lineage.cancelled) {',
    expect: /ncontrolled/,
  },
];
