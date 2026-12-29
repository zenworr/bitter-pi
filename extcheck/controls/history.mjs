export default [
  {
    breaks: 'joining History and Agents loses current-branch support in discovery',
    file: 'src/shared/history-tool.ts',
    from: "current ? 'branch-history' : true",
    to: "current && !agent ? 'branch-history' : true",
    expect: /missing branch history capability/,
  },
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
    breaks: 'ending a Code Mode script revokes the shared path',
    file: 'src/history/index.ts',
    from: "pi.on('agent_settled', () => files.close());",
    to: "pi.on('agent_settled', () => files.close()); pi.on('tool_execution_end', e => { if (e.toolName === 'codemode') return files.close(); });",
    expect: /script path must stay readable and shared until run end/,
  },
  {
    breaks: 'the export is not kept for the next run',
    file: 'src/history/index.ts',
    from: 'if (!keep || idle || epoch !== generation) return discard(file);',
    to: 'return discard(file);',
    expect: /rebuilt instead of reusing the export/,
  },
];
