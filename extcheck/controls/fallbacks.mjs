export default [
  {
    breaks: 'a handoff is written again for every turn',
    file: 'src/checkpoints/index.ts',
    from: 'pi.appendEntry(handoffType, { id: saved.id, summary });',
    to: '',
    expect: /made other requests/,
  },
  {
    breaks: 'Pi summarizes a placeholder instead of the earlier history',
    file: 'src/checkpoints/index.ts',
    from: 'preparation.previousSummary = summary;',
    to: '',
    expect: /expected portable-\d+-end/,
  },
];
