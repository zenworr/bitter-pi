export default [{
  breaks: 'nested agents lose their Stop action',
  file: 'src/agents/menu.ts',
  from: "if (active(live)) choices.push('Stop');",
  to: "if (!live.owner && active(live)) choices.push('Stop');",
  expect: /Conversation \+Stop/,
}];
