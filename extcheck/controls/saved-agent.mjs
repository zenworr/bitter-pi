export default [
  {
    breaks: 'a usage warning becomes a worker error',
    file: 'src/agents/agents.ts',
    from: "if (warning) this.ctx?.ui.notify(warning, 'warning');",
    to: "if (warning) { this.ctx?.ui.notify(warning, 'warning'); j.error = warning; }",
    expect: /usage warning spoiled the answer/,
  },
  {
    breaks: 'only immediate forks can read a worker transcript',
    file: 'src/agents/history.ts',
    from: 'path = header.parentSession;',
    to: 'return false;',
    expect: /worker transcript unavailable/,
  },
];
