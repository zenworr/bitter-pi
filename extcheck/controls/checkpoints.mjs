export default [
  {
    breaks: 'the handoff loses the user prompts alongside the encrypted state',
    file: 'src/checkpoints/native.ts',
    from: 'input: [...outgoing(window.users), outgoing(window.item), ...body.input]',
    to: 'input: [outgoing(window.item), ...body.input]',
    expect: /wrong native replay prompts/,
  },
];
