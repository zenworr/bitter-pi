export default [
  {
    breaks: 'context counts each returned result twice',
    file: 'src/session/meter.ts',
    from: 'tokens(used + added)',
    to: 'tokens(used + 2 * added)',
    expect: /context must include exactly the returned results/,
  },
  {
    breaks: 'the batch duration omits the slow tool',
    file: 'src/session/meter.ts',
    from: 'elapsed(performance.now() - start)',
    to: 'elapsed(0)',
    expect: /missing aggregate batch duration/,
  },
  {
    breaks: 'the model no longer sees a reading after a tool round',
    file: 'extensions/session.ts',
    from: '  registerMeter(pi);',
    to: '',
    expect: /one reading per completed turn/,
  },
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
