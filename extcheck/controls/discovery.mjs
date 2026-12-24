export default [
  {
    breaks: 'root-only extensions also load in children',
    file: 'src/shared/settings.ts',
    from: 'filters.push(`-${file}`);',
    to: ';',
    expect: /DDDDNNNN/,
  },
];
