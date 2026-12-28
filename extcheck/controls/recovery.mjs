export default [
  {
    breaks: 'a late stop by a supervisor withdraws the lead’s notice',
    file: 'src/shared/mail.ts',
    from: "if (by === 'caller') withdraw(line);",
    to: 'withdraw(line);',
    expect: /failed lead lists 2 pending messages, not 3/,
  },
  {
    breaks: 'a worker expects a reply before its failed lead resumes',
    file: 'src/shared/wait.ts',
    from: "{ event: 'closed', pendingResume: true }",
    to: "{ event: 'closed' }",
    expect: /worker expected a reply from an inactive lead/,
  },
  {
    breaks: 'a failed request cancels the work it delegated',
    file: 'src/agents/agents.ts',
    from: 'const children = j.error && !signal.aborted ? [] : [...j.delegates];',
    to: "const children = [...j.delegates]; for (const k of children) this.stop(k, 'owner_end');",
    expect: /the failure stopped the worker/,
  },
  {
    breaks: 'the supervisor cannot reach the surviving agents',
    file: 'src/agents/agents.ts',
    from: 'supervisor = supervisor.owner;',
    to: 'break;',
    expect: /ncontrolled/,
  },
  {
    breaks: 'the supervisor keeps control after the lead resumes',
    file: 'src/agents/agents.ts',
    from: `live.survivors = undefined;
      j.delegates = live.delegates;
      for (const child of j.delegates) child.owner = j;`,
    to: 'j.delegates = live.delegates;',
    expect: /main agent kept control after the lead resumed/,
  },
  {
    breaks: 'unread mail is lost when the request fails',
    file: 'src/agents/agents.ts',
    from: 'if (resumable(j)) box.park();',
    to: 'if (false) box.park();',
    expect: /failure notice counted undefined pending messages, not 1/,
  },
  {
    breaks: 'the resumed lead starts with an empty inbox',
    file: 'src/shared/mail.ts',
    from: 'next.box = box;',
    to: '',
    expect: /resumed lead received 0 of 3 queued messages/,
  },
];
