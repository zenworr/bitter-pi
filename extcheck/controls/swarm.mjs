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
    // Charge each UI update before coalescing, not each paint. A generation starts
    // and finishes 15 invocations. With 224 extra agents, even those 30 updates
    // alone add 168 ms of synchronous work, without allocating strings in a loop.
    breaks: 'simulate a fleet scan costing 25 µs per listed agent on each UI update',
    file: 'src/agents/ui.ts',
    from: '  function schedule() {',
    to: `  const pause = new Int32Array(new SharedArrayBuffer(4));
  function schedule() {
    Atomics.wait(pause, 0, 0, app.list().length * 0.025);`,
    expect: /^swarm: "one more generation" gets slower as it grows/,
  },
];
