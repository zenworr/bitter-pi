export default [
  {
    breaks: 'Store adds a direct tool declaration',
    file: 'extensions/store.ts',
    from: 'exposure: "codemode"',
    to: 'exposure: "direct"',
    expect: /store: store_keys in Code Mode/,
  },
  {
    breaks: 'only the last hint survives when Browser and Computer share Code Mode',
    file: 'src/shared/loadout.ts',
    from: 'name === self ||',
    to: "name === self || false &&",
    expect: /browser,computer: (browser|computer) in Code Mode/,
  },
];
