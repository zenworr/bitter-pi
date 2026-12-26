export default [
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
