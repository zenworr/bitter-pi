export default [
  {
    breaks: 'a later acknowledgment replaces the answer',
    file: 'src/agents/runner.ts',
    from: '(job.earlierAnswers ??= []).push(answer);',
    to: ';',
    expect: /earlierAnswers|Review: the unit/,
  },
];
