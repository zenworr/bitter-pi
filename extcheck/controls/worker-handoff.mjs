export default [
  {
    breaks: 'worker reports only a generic abort when checkpoint conversion fails',
    file: 'src/checkpoints/index.ts',
    from: 'if (turnAnchor) handoffError = reason;',
    to: 'if (turnAnchor) handoffError = undefined;',
    expect: /lost handoff failure/,
  },
  {
    breaks: 'preflight on a smaller model drops the conversion failure before the turn',
    file: 'src/checkpoints/index.ts',
    from: 'if (!ctx.signal?.aborted) handoffError = undefined;',
    to: 'handoffError = undefined;',
    expect: /lost handoff failure \(preflight\)/,
  },
];
