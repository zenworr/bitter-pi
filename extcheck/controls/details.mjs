export default [
  {
    breaks: 'Session omits the recent-message target',
    file: 'src/session/cards.cjs',
    from: 'valid(context.keepRecentTokens)',
    to: 'false',
    expect: /missing configured recent-message target/,
  },
  {
    breaks: 'Archive no longer explains when its export expires',
    file: 'src/shared/display.cjs',
    from: "theme.fg('muted', 'Temporary export",
    to: "title !== 'Archive' && theme.fg('muted', 'Temporary export",
    expect: /expected three temporary export labels/,
  },
  {
    breaks: 'Processes omits worker capacity',
    file: 'src/shared/display.cjs',
    from: "const slots = title === 'Processes'",
    to: 'const slots = false',
    expect: /missing worker capacity at export/,
  },
  {
    breaks: 'Info omits the job label',
    file: 'src/jobs/inspect.cjs',
    from: 'const label = line(x.label || "", true);',
    to: 'const label = "";',
    expect: /missing wrapped job label/,
  },
  {
    breaks: 'the stop confirmation clips the end of the label',
    file: 'src/jobs/inspect.cjs',
    from: 'if (confirm) label = middle(',
    to: 'if (false) label = middle(',
    expect: /stop confirmation lost the platform/,
  },
  {
    breaks: 'Info drops stop attribution',
    file: 'src/jobs/inspect.cjs',
    from: 'stopped ? "Stopped by user"',
    to: 'false ? "Stopped by user"',
    expect: /missing user stop or signal/,
  },
];
