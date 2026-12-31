export default [
  {
    breaks: 'a usage warning becomes a worker error',
    file: 'src/agents/agents.ts',
    from: "if (warning) notify(this.ctx, warning);",
    to: "if (warning) { notify(this.ctx, warning); j.error = warning; }",
    expect: /usage warning spoiled the answer/,
  },
  {
    breaks: 'only immediate forks can read a worker transcript',
    file: 'src/agents/history.ts',
    from: 'path = header.parentSession;',
    to: 'return false;',
    expect: /worker transcript unavailable/,
  },
  {
    breaks: 'a later continuation makes the earlier completed transcript unreadable',
    file: 'src/agents/history.ts',
    from: "if (policy === 'completed' && leafId)",
    to: 'if (false)',
    expect: /worker transcript unavailable/,
  },
];
