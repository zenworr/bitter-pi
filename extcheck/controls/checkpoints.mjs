export default [
  {
    breaks: 'the handoff loses the user prompts alongside the encrypted state',
    file: 'src/checkpoints/native.ts',
    from: 'input: [...outgoing(window.users), outgoing(window.item), ...body.input]',
    to: 'input: [outgoing(window.item), ...body.input]',
    expect: /wrong native replay prompts/,
  },
  {
    breaks: 'temporary throttling prevents resuming with the previous checkpoint',
    file: 'src/checkpoints/native.ts',
    from: 'status < 500 && status !== 429',
    to: 'status < 500',
    expect: /expected one continuation after the outage/,
  },
  {
    breaks: 'the model receives no reason for the failed summary',
    file: 'src/checkpoints/index.ts',
    from: 'Compaction failed: ${reason}',
    to: 'Compaction failed.',
    expect: /missing automatic failure notice/,
  },
  {
    breaks: 'compact() omits the pause while automatic compaction is enabled',
    file: 'src/session/compact.ts',
    from: 'failure(event.notice,',
    to: "failure(event.notice.split(' Automatic attempts')[0],",
    expect: /expected a failure notice/,
  },
  {
    breaks: 'each tool result gets another reminder',
    file: 'src/checkpoints/index.ts',
    from: 'if (postponed?.projected) {',
    to: 'if (false) {',
    expect: /repeated automatic attempt or pause/,
  },
];
