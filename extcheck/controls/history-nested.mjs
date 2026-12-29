export default [
  {
    breaks: 'the parent cannot tell whether its conversation is shared by default',
    file: 'src/agents/controls.ts',
    from: 'Default false. If enabled and history is allowed:',
    to: 'If enabled and history is allowed:',
    expect: /caller cannot distinguish optional history access from inline context/,
  },
  {
    breaks: 'History drops nested calls',
    file: 'src/shared/pi-transcript.mjs',
    from: 'if (branch && Array.isArray(nestedCalls?.calls))',
    to: 'if (false)',
    expect: /missing parent nested read/,
  },
  {
    breaks: 'partial worker evidence looks complete',
    file: 'src/shared/pi-transcript.mjs',
    from: 'complete: nestedCalls.complete,',
    to: 'complete: true,',
    expect: /worker record must signal omitted arguments/,
  },
];
