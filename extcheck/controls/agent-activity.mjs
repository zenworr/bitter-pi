export default [
  {
    breaks: 'only visible text counts as streaming progress',
    file: 'src/agents/runner.ts',
    from: 'if (job.progress) job.progress.lastProgressAt = Date.now();',
    to: "if (job.progress && (e.type !== 'message_update' || e.assistantMessageEvent.type === 'text_delta')) job.progress.lastProgressAt = Date.now();",
    expect: /reasoning did not advance progress/,
  },
  {
    breaks: 'a wait hides a parallel Bash call',
    file: 'src/agents/runner.ts',
    from: 'const tool = tools.values().next().value',
    to: 'const tool = waits.size ? undefined : tools.values().next().value',
    expect: /timed out waiting for .*Running bash/,
  },
  {
    breaks: 'a peer sees the activity of an agent it cannot control',
    file: 'src/agents/agents.ts',
    from: 'if (!controlled) return peer;',
    to: 'if (!controlled) return { ...peer, ...j?.progress };',
    expect: /activity leaked to a peer/,
  },
  {
    breaks: 'a lead waiting for its helper appears to be settling',
    file: 'src/agents/runner.ts',
    from: "phase('waiting');",
    to: "phase('settling');",
    expect: /delegate wait confused with a tool or settlement/,
  },
  {
    breaks: 'retry backoff looks like active inference',
    file: 'src/agents/runner.ts',
    from: "case 'auto_retry_start':",
    to: "case 'auto_retry_start': return phase('inference');",
    expect: /missing retry backoff on resume/,
  },
];
