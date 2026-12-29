export default [
  {
    breaks: 'Enter leaves an active timed inbox wait blocked',
    file: 'src/shared/wait.ts',
    from: 'if (interruptible) box.interruptible.add(interrupt);',
    to: 'if (direct || bare) box.interruptible.add(interrupt);',
    expect: /check failed: active inbox wait blocked with correction queued/,
  },
  {
    breaks: 'the next inbox wait blocks behind the same correction',
    file: 'src/shared/wait.ts',
    from: 'if (!settled && interruptible && box.steering?.())',
    to: 'if (!settled && direct && box.steering?.())',
    expect: /check failed: next inbox wait blocked with correction queued/,
  },
  {
    breaks: 'steering interrupts targeted waits in the same script',
    file: 'src/shared/wait.ts',
    from: 'const timedInbox = !targets && messageFrom === undefined &&',
    to: 'const timedInbox =',
    expect: /steering interrupted a targeted script wait/,
  },
  {
    breaks: 'the script mistakes an interruption for a timeout',
    file: 'src/shared/wait.ts',
    from: "result.resolve({ event: 'interrupted' });",
    to: "result.resolve({ event: 'timeout' });",
    expect: /wrong events for consecutive inbox waits/,
  },
];
