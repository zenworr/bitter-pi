export default [
  {
    breaks: 'a reload keeps the old agent sessions alive',
    file: 'src/agents/agents.ts',
    from: '    this.evict(true);',
    to: '    process.retainedSessions = [...this.jobs.values()]; this.evict(true);',
    expect: /a reload freed less than half/,
  },
  {
    breaks: 'stopping an agent no longer reaches the jobs of its workers',
    file: 'src/shared/mail.ts',
    from: 'const tree = subtree(line);',
    to: 'const tree = [line];',
    expect: /outlived its agent/,
  },
  {
    breaks: 'a cancelled agent keeps its slot',
    file: 'src/agents/agents.ts',
    from: '        this.slots--;\n',
    to: '        if (!j.controller.signal.aborted) this.slots--;\n',
    expect: /queued despite spare slots|Concurrent subagent limit reached/,
  },
  {
    breaks: 'amplified fleet scan: every update serializes each agent’s usage 50 times',
    file: 'src/agents/ui.ts',
    from: '    render(app.active?.() ?? app.list().filter(active));\n',
    to: '    for (const j of app.list()) for (let i = 0; i < 50; i++) JSON.stringify(j.usage);\n    render(app.active?.() ?? app.list().filter(active));\n',
    expect: /^swarm: "(?:one more generation|fix while agents edit)" gets slower as it grows/,
  },
];
