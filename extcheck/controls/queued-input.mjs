export default [
  {
    breaks: 'aborting a billing failure loses the queued correction',
    file: 'src/checkpoints/index.ts',
    from: 'if (inserted && rejected(message, inserted)) {',
    to: `if (message.provider === 'claude-code' && message.errorMessage?.includes('Claude Code billing:')) return ctx.abort();
    if (inserted && rejected(message, inserted)) {`,
    expect: /ended "aborted": Claude Code billing:/,
  },
  {
    breaks: 'a Claude billing diagnostic cancels native compaction instead of allowing text fallback',
    file: 'src/checkpoints/native.ts',
    from: 'if (status === 401 || status === 402)',
    to: `if (result.errorMessage?.includes('Claude Code billing:') || status === 401 || status === 402)`,
    expect: /expected one text fallback and continuation after the native billing diagnostic/,
  },
  {
    breaks: 'the follow-up cancels the requested cut',
    file: 'src/session/compact.ts',
    from: "pending = ctx.hasPendingMessages() ? { input: 'queued' } : {};",
    to: 'pending = {};',
    expect: /expected one cut at settlement/,
  },
  {
    breaks: 'a redundant continuation runs after answering the follow-up',
    file: 'src/session/compact.ts',
    from: "if (request.input === 'delivered' && !ctx.hasPendingMessages()) return;",
    to: '',
    expect: /expected only the queued follow-up/,
  },
];
