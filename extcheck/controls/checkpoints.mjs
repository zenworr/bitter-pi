export default [
  {
    breaks: 'the handoff loses the user prompts alongside the encrypted state',
    file: 'src/checkpoints/native.ts',
    from: 'input: [...window.users, window.item, ...body.input]',
    to: 'input: [window.item, ...body.input]',
    expect: /wrong native replay prompts/,
  },
];
