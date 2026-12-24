export default [
  {
    breaks: 'edits no longer remove messages from the export',
    file: 'src/history/index.ts',
    from: 'if (!edited.delete(entry.id)) pending.push(entry);',
    to: 'pending.push(entry);',
    expect: /wrong branch/,
  },
  {
    breaks: 'a refresh within a run rebuilds the export',
    file: 'src/history/index.ts',
    from: 'if (old && entry === old.leaf && !edited.size && (await intact(old))) {',
    to: 'if (false) {',
    expect: /wrong export path lifetime/,
  },
  {
    breaks: 'the export is not kept for the next run',
    file: 'src/history/index.ts',
    from: 'if (!keep || idle || epoch !== generation) return discard(file);',
    to: 'return discard(file);',
    expect: /rebuilt instead of reusing the export/,
  },
];
