export default [
  {
    breaks: 'only Ctrl+O can open automatic completion notices',
    file: 'src/shared/display.cjs',
    from: 'expanded = !expanded;',
    to: 'expanded = false;',
    expect: /timed out waiting for \/21 files checked\//,
  },
  {
    breaks: 'an unnamed job cannot be identified in chat',
    file: 'src/shared/cards.cjs',
    from: 'label(args.label) || shortId(value.id) || title',
    to: 'label(args.label) || title',
    expect: /unlabeled job lost its short name/,
  },
];
