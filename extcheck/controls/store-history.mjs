const file = 'extensions/store.ts';
export default [{
  breaks: 'copies every entry on the way through the branch', file,
  from: 'session.getEntry(e.parentId) : undefined', to: 'structuredClone(session.getEntry(e.parentId)) : undefined',
  expect: /"listing ms" is too high/,
}, {
  breaks: 'every listing keeps its copy of the branch', file,
  from: 'const session = ctx.sessionManager;', to: "const session = ctx.sessionManager, kept = session.getBranch(); process.on('exit', () => kept);",
  expect: /"heap growth MiB" is too high/,
}];
