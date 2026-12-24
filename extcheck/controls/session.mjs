export default [
  {
    breaks: 'an inactive branch contributes to the active compaction count',
    file: 'src/session/info.ts',
    from: 'if (entry.id !== next) continue;',
    to: "if (entry.id !== next) { if (entry.type === 'compaction') count++; continue; }",
    expect: /only the active cut counts/,
  },
  {
    breaks: 'the model sees the full window instead of the remaining context',
    file: 'src/session/info.ts',
    from: 'Math.max(0, window - used)',
    to: 'window',
    expect: /remaining context/,
  },
  {
    breaks: 'a successful compaction loses the resumed turn',
    file: 'src/session/compact.ts',
    from: 'pi.sendUserMessage(',
    to: 'if (false) pi.sendUserMessage(',
    expect: /expected one summary and one resumed inspection: 1\/1/,
  },
];
