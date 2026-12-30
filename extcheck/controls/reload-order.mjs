export default [
  {
    breaks: 'shutdown joins Agents before cancelling a job still opening its session',
    file: 'src/shared/processes.ts',
    from: 'this.agents?.close?.(), this.jobs?.close?.()',
    to: 'await this.agents?.close?.(), this.jobs?.close?.()',
    expect: /reload did not stop both peers before joining cleanup/,
  },
  {
    breaks: 'a queued worker stopped by reload is attributed to the caller',
    file: 'src/agents/agents.ts',
    from: 'j.stopReason = reason;',
    to: "j.stopReason = j.status === 'queued' ? 'caller' : reason;",
    expect: /lost stopped worker after reload/,
  },
];
