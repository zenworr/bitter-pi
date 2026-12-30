export default [
  {
    breaks: 'an isolated worker inherits parent text despite a later history veto',
    file: 'src/agents/scope.ts',
    from: "if (o.job.parentHistory && !selected('history'))",
    to: 'if (false)',
    expect: /queued worker received parent history after -history/,
  },
  {
    breaks: 'a queued worker opens with its old tool defaults',
    file: 'src/agents/scope.ts',
    from: 'terminalSelection(cli, settingsManager.getSettings().defaultTools,',
    to: "terminalSelection(cli, settingsManager.getSettings().defaultTools?.filter(name => name !== '-read'),",
    expect: /queued worker kept read or gained edit/,
  },
];
