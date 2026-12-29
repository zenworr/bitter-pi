export default [
  {
    breaks: 'a message removed on one branch stays in its export',
    file: 'src/history/index.ts',
    from: 'if (!edited.delete(entry.id)) pending.push(entry);',
    to: 'pending.push(entry);',
    expect: /wrong right branch/,
  },
  {
    breaks: 'the next prompt exports the whole branch again',
    file: 'src/history/index.ts',
    from: 'if (!keep || idle || epoch !== generation) return discard(file);',
    to: 'return discard(file);',
    exceeds: 'export after another prompt, % of a switch',
  },
];
