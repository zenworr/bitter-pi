export default [
  {
    breaks: 'root-only extensions also load in children',
    file: 'src/shared/settings.ts',
    from: 'filters.push(`-${file}`);',
    to: ';',
    expect: /DDDDNNNN/,
  },
  {
    breaks: 'JavaScript jobs lose the ability to launch agents',
    file: 'src/jobs/javascript.cjs',
    from: 'launch.creator && hub.agents',
    to: 'false',
    expect: /missing nested result at the root: [^]*tools\.agent_run does not exist/,
  },
];
