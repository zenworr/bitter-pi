export default [
  {
    breaks: 'a later acknowledgment replaces the answer',
    file: 'src/agents/runner.ts',
    from: '(job.earlierAnswers ??= []).push(answer);',
    to: ';',
    expect: /earlierAnswers|Review: the unit/,
  },
  {
    breaks: 'resuming ignores the requested model',
    file: 'src/agents/agents.ts',
    from: "const restore = old && a.model === undefined;",
    to: 'const restore = old;',
    expect: /worker request used the wrong model/,
  },
];
