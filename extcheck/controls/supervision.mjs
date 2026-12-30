export default [
  {
    breaks: 'temporary supervision grants access to the worker’s conversation',
    file: 'src/agents/agents.ts',
    from: "if (role === 'owner') return r;",
    to: "if (role === 'owner' || role === 'supervisor') return r;",
    expect: /supervision did not explain transcript and resume limits: allowed/,
  },
  {
    breaks: 'Code Mode omits live activity from the wait signature',
    file: 'src/shared/processes.ts',
    from: 'activity: Type.Optional(Type.String()),',
    to: '',
    expect: /wait signature misplaced live progress/,
  },
  {
    breaks: 'a full pool queues the lead and leaves its workers without a supervisor',
    file: 'src/agents/agents.ts',
    from: 'if (live && this.slots >= opts.maxConcurrent && waiting(live))',
    to: 'if (false)',
    expect: /a full pool queued the failed lead/,
  },
  {
    breaks: 'a wait outlasts the supervisor’s control',
    file: 'src/agents/agents.ts',
    from: 'for (const check of this.hub.moves) check();',
    to: '',
    expect: /the earlier wait did not end when control returned: still waiting/,
  },
  {
    breaks: 'a stop by the supervisor looks like the lead’s own',
    file: 'src/shared/processes.ts',
    from: "target.inherited ? 'supervisor' : 'caller'",
    to: "'caller'",
    expect: /the stop was not attributed to the supervisor/,
  },
  {
    breaks: 'the lead gets no notice of a worker its supervisor stopped',
    file: 'src/agents/agents.ts',
    from: "if (j.notify && !this.hub.closed && j.lineage.cancelled !== 'caller') {",
    to: "if (j.notify && !this.hub.closed && !['caller', 'supervisor'].includes(j.lineage.cancelled!)) {",
    expect: /resumed lead did not learn who stopped its worker/,
  },
];
