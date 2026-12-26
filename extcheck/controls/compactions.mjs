export default [
  {
    breaks: 'native compaction drops the readings the model already saw',
    file: 'src/checkpoints/index.ts',
    from: 'if (meter) prefix = addMeters(prefix)?.messages ?? prefix;',
    to: '',
    expect: /the cut must send the last request/,
  },
  {
    breaks: 'a second cut loses the prompts kept by the one before',
    file: 'src/checkpoints/native.ts',
    from: "const earlier = previous && 'item' in previous.window ? previous.window.users : [];",
    to: 'const earlier = [];',
    expect: /kept the wrong prompts/,
  },
  {
    breaks: 'the replay leaves the kept prompts out',
    file: 'src/checkpoints/native.ts',
    from: 'input.splice(i, 1, ...outgoing(window.users), outgoing(window.item));',
    to: 'input.splice(i, 1, outgoing(window.item));',
    expect: /kept the wrong prompts/,
  },
  {
    breaks: 'each compaction walks the whole branch again',
    file: 'src/checkpoints/index.ts',
    from: 'const model = nativeModel(ctx);',
    to: 'const model = nativeModel(ctx); for (const e of ancestors(ctx.sessionManager)) void e;',
    expect: /Reads more entries as it grows/,
  },
];
