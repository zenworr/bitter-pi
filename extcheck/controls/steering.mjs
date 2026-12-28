export default [
  {
    breaks: 'a wait for a message looks like a wait for completion',
    file: 'src/shared/cards.cjs',
    from: 'Waiting to hear from ${targets}',
    to: 'Waiting for ${targets} to finish',
    expect: /timed out waiting for .*Waiting to hear from Fixture test/,
  },
  {
    breaks: 'any completion looks like all completions',
    file: 'src/shared/cards.cjs',
    from: "args.mode === 'any' ? 'the first of' : 'all'",
    to: "'all'",
    expect: /timed out waiting for .*Waiting for the first of 2/,
  },
  {
    breaks: 'the correction looks like a stop request',
    file: 'src/shared/cards.cjs',
    from: 'Your input interrupted the wait',
    to: 'Stopped',
    expect: /missing wait interruption receipt/,
  },
  {
    breaks: 'Enter leaves a direct wait for a specific job blocked',
    file: 'src/shared/wait.ts',
    from: 'if (interruptible) box.interruptible.add(interrupt);',
    to: 'if (!direct && interruptible) box.interruptible.add(interrupt);',
    expect: /timed out waiting for \/Tested completionOf\//,
  },
];
