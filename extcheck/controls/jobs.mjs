export default [
  {
    breaks: 'a paused log follows new output',
    file: 'src/jobs/inspect.ts',
    from: 'scroll = follow && !showInfo ? end : Math.min(scroll, end);',
    to: 'scroll = !showInfo ? end : Math.min(scroll, end);',
    expect: /timed out waiting for \/record \d{5} ok\/ on the screen/,
  },
];
