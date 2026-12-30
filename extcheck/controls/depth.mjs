export default [
  {
    breaks: 'an unpinned reviewer regains Bash instead of inheriting read from the lead',
    file: 'src/shared/execution.ts',
    from: 'return names.filter(name => active.includes(name)',
    to: "return names.filter(name => name === 'bash' || active.includes(name)",
    expect: /wrong built-ins for reviewer/,
  },
  {
    breaks: 'nested agents inherit the caller’s active identity',
    file: 'src/agents/scope.ts',
    from: 'opts.sections.bitter_agent = current;',
    to: "opts.customPrompt += '\\n\\n' + current;",
    expect: /wrong active agent identity/,
  },
  {
    breaks: 'delegation still stops at depth two by default',
    file: 'src/agents/agents.ts',
    from: 'return limit === null || depth < limit;',
    to: 'return depth < (limit ?? 2);',
    expect: /delegation missing below the limit/,
  },
  {
    breaks: 'a profile can delegate past the configured limit',
    file: 'src/agents/agents.ts',
    from: 'return limit === null || depth < limit;',
    to: 'return true;',
    expect: /explicit depth limit ignored/,
  },
  {
    breaks: 'an unlisted profile can be launched by name',
    file: 'src/agents/agents.ts',
    from: '!permitted(this.registry, parent.allowedSubagents)(p)',
    to: 'false',
    expect: /profile allowlist not enforced/,
  },
  {
    breaks: 'a nested launch can queue behind its own callers',
    file: 'src/agents/agents.ts',
    from: 'depth > 1 && this.slots >= opts.maxConcurrent',
    to: 'false',
    expect: /nested launch escaped the pool/,
  },
];
