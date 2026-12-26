export default [
  {
    breaks: 'switching models cancels a native cut in progress',
    file: 'src/checkpoints/index.ts',
    from: 'turnRoute = undefined;\n    clearReplay();',
    to: 'turnRoute = undefined;\n    cancel();',
    expect: /expected one cut, handoff and continuation across the switch/,
  },
  {
    breaks: 'rejection points back before compaction instead of the last good reply',
    file: 'src/checkpoints/index.ts',
    from: 'Open /tree and select the last good reply before the rejection.',
    to: 'Open /tree and select a message from before compaction.',
    expect: /expected \/tree advice pointing to the last good reply/,
  },
];
