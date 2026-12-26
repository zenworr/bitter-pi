export default [
  {
    breaks: 'watching output holds a job notice until the panel closes',
    file: 'src/jobs/inspect.cjs',
    from: 'c.monitor(on && !confirm);',
    to: 'c.monitor(false);',
    expect: /there was no reply within 4 seconds/,
  },
  {
    breaks: 'a worker conversation prevents the next reply',
    file: 'src/agents/conversation.ts',
    from: 'monitor?.(on);',
    to: 'monitor?.(false);',
    expect: /there was no reply within 4 seconds/,
  },
  {
    breaks: 'delivery ignores a question in front of the job view',
    file: 'src/jobs/inspect.cjs',
    from: 'c.monitor(on && !confirm);',
    to: 'c.monitor(!confirm);',
    expect: /notice pending|a stacked question must hold idle delivery/,
  },
];
