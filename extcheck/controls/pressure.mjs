export default [
  {
    breaks: 'recovery from an overflow drops the checkpoint',
    file: 'src/checkpoints/index.ts',
    from: 'if (willRetry || customInstructions || !model) return await prepareText(false);',
    to: 'if (willRetry || customInstructions || !model) return;',
    expect: /lost the earlier history|overflow recovery used/,
  },
];
