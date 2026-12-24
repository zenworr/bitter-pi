export default [
  {
    breaks: 'System reports every turn, not just a changed decision',
    file: 'extensions/system.ts',
    from: 'if (policy === last) return;',
    to: '',
    expect: /an ordinary turn/,
  },
  {
    breaks: 'a job started by the model ends without an event',
    file: 'src/jobs/controller.cjs',
    from: 'pi.events.emit(END, end);',
    to: '',
    expect: /jobs:end completed null/,
  },
  {
    breaks: 'Jobs replies to status requests for a different session',
    file: 'src/jobs/controller.cjs',
    from: 'r?.sessionId === sessionId &&',
    to: '',
    expect: /late subscription and foreign session/,
  },
  {
    breaks: 'Computer hides failed calls from subscribers',
    file: 'src/computer/index.ts',
    from: "pi.events.emit('bitter-pi:computer:used',",
    to: "if (outcome === 'ok') pi.events.emit('bitter-pi:computer:used',",
    expect: /job listeners missed a failure or recovery/,
  },
  {
    breaks: 'a subagent also forwards its correctly tagged History export to the root bus',
    file: 'src/agents/agents.ts',
    from: 'j.delivery = delivery(pi, () => line().box);',
    to: `j.delivery = delivery(pi, () => line().box);
          pi.events.on('bitter-pi:history:exported', data => this.pi.events.emit('bitter-pi:history:exported', data));`,
    expect: /History must reach only the exporting session/,
  },
];
