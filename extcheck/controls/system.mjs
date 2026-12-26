export default [
  {
    breaks: 'a late model switch keeps the previous threshold',
    file: 'src/shared/compaction-facts.ts',
    from: 'if (current && fact && fact !== current)',
    to: 'if (false)',
    expect: /wrong compaction facts on model switch/,
  },
  {
    breaks: 'the meter is not explained in the system prompt',
    file: 'src/system/index.ts',
    from: 'session && meterAllowed(ctx)',
    to: 'false',
    expect: /expected \[Pi\] ctx once/,
  },
];
