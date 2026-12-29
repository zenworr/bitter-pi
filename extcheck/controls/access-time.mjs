export default [
  {
    breaks: 'the toolbar omits the date of a next-day deadline',
    file: 'src/browser/extension/switch.js',
    from: 'dateStyle, timeStyle:',
    to: 'timeStyle:',
    expect: /toolbar lost deadline for 86400000/,
  },
  {
    breaks: 'renewal leaves the previous deadline on the toolbar',
    file: 'src/browser/extension/switch.js',
    from: "if (status === 'on') indicateOn();",
    to: '',
    expect: /toolbar lost deadline for 86400000/,
  },
  {
    breaks: 'unlimited access has the same label as an unspecified grant',
    file: 'src/browser/extension/switch.js',
    from: "indicate('On until you turn it off')",
    to: "indicate('On')",
    expect: /toolbar lost deadline for null/,
  },
  {
    breaks: 'recording drops the reported time when adding the file path',
    file: 'src/browser/index.ts',
    from: '...JSON.parse(raw.toString()), path: temp(logName)',
    to: 'tabId: JSON.parse(raw.toString()).tabId, path: temp(logName)',
    expect: /recording lost the target, file or access time/,
  },
  {
    breaks: 'Computer treats an older helper as unlimited',
    file: 'src/computer/index.ts',
    from: 'absent means unknown',
    to: 'absent means unlimited',
    expect: /computer must explain measurement time, unlimited and unknown access/,
  },
];
