export default [
  {
    breaks: 'a checkpoint stays active after leaving its branch',
    file: 'src/checkpoints/index.ts',
    from: "pi.on('session_tree', resetBranch);",
    to: "pi.on('session_tree', (_, ctx) => { if (active) active.leaf = ctx.sessionManager.getLeafId(); });",
    expect: /branch replayed/,
  },
];
