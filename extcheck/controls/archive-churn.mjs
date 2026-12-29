export default [
  {
    breaks: 'each profile rebuilds the cache of the other',
    file: 'src/archive/archive.mjs',
    from: 'return realpathSync(dir);',
    to: 'return dir;',
    expect: /the other profile rebuilt the cache/,
  },
  {
    breaks: 'every export reads all sessions again',
    file: 'src/archive/archive.mjs',
    from: 'const reuse = saved && saved.version === input.version;',
    to: 'const reuse = false;',
    exceeds: 'export after changes, % of the first',
  },
  {
    breaks: 'text removed by an edit stays in the export',
    file: 'src/archive/pi.mjs',
    from: "if (e?.type === 'context_edit' && e.targetId) edited.add(e.targetId);",
    to: '',
    expect: /export 2: expected \d+ rows/,
  },
];
