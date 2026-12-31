export default [
  {
    breaks: 'the menu filters out live work from other branches',
    file: 'src/agents/records.ts',
    from: 'live.filter(j => !away(j) || active(j))',
    to: 'live.filter(j => !away(j))',
    expect: /Running on other branches/,
  },
  {
    breaks: 'a missing final record becomes a confirmed stop',
    file: 'src/agents/records.ts',
    from: "status: 'unknown', interrupted",
    to: "status: 'stopped', stopReason: 'session_end', interrupted",
    expect: /Writer|Outcome unknown/,
  },
  {
    breaks: 'a checkpoint on an earlier branch permits resuming a changed conversation',
    file: 'src/agents/runner.ts',
    from: 'job.interrupted ? parentSession : undefined',
    to: 'parentSession',
    expect: /resume accepted a changed transcript/,
  },
  {
    breaks: 'the meter counts agents working on another branch',
    file: 'src/agents/agents.ts',
    from: 'j.lineage === self || !this.records.here(j)',
    to: 'j.lineage === self',
    expect: /reading counted a worker from another branch/,
  },
  {
    breaks: 'History discards progress past an interrupted checkpoint',
    file: 'src/agents/history.ts',
    from: "policy === 'interrupted' ? parent.getSessionFile() : undefined",
    to: 'undefined',
    expect: /lost interrupted worker progress/,
  },
  {
    breaks: 'Conversation hides saved progress after an interrupted run',
    file: 'src/agents/conversation.ts',
    from: "savedPolicy(job) === 'interrupted'",
    to: 'false',
    expect: /Conversation lost interrupted worker progress/,
  },
];
