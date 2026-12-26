export default [
  {
    breaks: 'a job notice loses user attribution',
    file: 'src/jobs/notices.cjs',
    from: '100)), reason, stopReason, exitCode',
    to: '100)), reason, exitCode',
    expect: /missing user stop in completion notice/,
  },
  {
    breaks: 'stopping an agent from the menu suppresses its requested notice',
    file: 'src/agents/index.ts',
    from: "app.stop(run, 'user')",
    to: 'app.stop(run)',
    expect: /timed out waiting for \/Verified active agent/,
  },
];
