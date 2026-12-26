export default [
  {
    breaks: 'only assistant replies can start the retained tail',
    file: 'src/checkpoints/index.ts',
    from: "role === 'user' && remaining >= 0 && !insideTools",
    to: 'false',
    expect: /expected cached prefix ending before both corrections/,
  },
];
