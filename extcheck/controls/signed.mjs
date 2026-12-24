export default [
  {
    breaks: 'a rejected signed block is not retried with its text',
    file: 'src/checkpoints/index.ts',
    from: 'continue: retry || event.continue,',
    to: 'continue: event.continue,',
    expect: /invalid compaction signature/,
  },
  {
    breaks: 'the signed block is replaced with its text',
    file: 'src/checkpoints/native.ts',
    from: 'content[0] = outgoing(window.block);',
    to: '',
    expect: /was not replayed exactly/,
  },
];
