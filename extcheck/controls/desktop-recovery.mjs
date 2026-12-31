export default [
  {
    breaks: 'desktop clients delete files before retry',
    file: 'src/shared/desktop-run.ts',
    from: "pi.on('agent_end', endRun);",
    to: "pi.on('agent_end', cleanup);",
    expect: /retry lost result files/,
  },
  {
    breaks: 'Computer keeps input held across retry',
    file: 'src/computer/index.ts',
    from: 'disconnect();\n    if (live)',
    to: 'shared?.close(Error(runEnded)); shared = undefined;\n    if (live)',
    expect: /kept the key held/,
  },
  {
    breaks: 'failed save hides the created tab ID',
    file: 'src/browser/index.ts',
    from: 'raw.length <= 1000',
    to: 'false',
    expect: /save failure lost result size, tab ID or input count/,
  },
  {
    breaks: 'a provider retry drops Browser subscriptions',
    file: 'src/shared/desktop-run.ts',
    from: "last.stopReason === 'error'",
    to: 'false',
    expect: /retry lost Browser subscription/,
  },
];
