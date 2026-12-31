export default [
  {
    breaks: 'the caller expects delegated work to outlive a JavaScript job',
    file: 'src/jobs/index.ts',
    from: 'Any subagents it launches stop when the job ends.',
    to: '',
    expect: /job caller not told when delegated work stops/,
  },
  {
    breaks: 'root-only extensions also load in children',
    file: 'src/shared/settings.ts',
    from: 'filters.push(`-${file}`);',
    to: ';',
    expect: /DDDDNNNN/,
  },
  {
    breaks: 'JavaScript jobs lose the ability to launch agents',
    file: 'src/jobs/javascript.ts',
    from: 'launch.creator && hub.agents',
    to: 'false',
    expect: /missing nested result at the root: [^]*tools\.agent_run does not exist/,
  },
  {
    breaks: 'JavaScript jobs start with default flags instead of CLI overrides',
    file: 'src/jobs/program.ts',
    from: 'applyFlags(session.extensionRunner);',
    to: '',
    expect: /child lost CLI flag overrides/,
  },
  {
    breaks: 'subagents start with default flags instead of CLI overrides',
    file: 'src/agents/scope.ts',
    from: 'applyFlags(child.extensionRunner);',
    to: '',
    expect: /child lost CLI flag overrides/,
  },
];
