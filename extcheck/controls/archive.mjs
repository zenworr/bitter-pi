export default [
  {
    breaks: 'Claude setup records hide the project directory',
    file: 'src/archive/claude.mjs',
    from: ', cwd: e.cwd',
    to: '',
    expect: /Claude search lost message directories/,
  },
  {
    breaks: 'aborted OpenCode answers look complete',
    file: 'src/archive/opencode.mjs',
    from: "errorName === 'MessageAbortedError'",
    to: 'false',
    expect: /archive must distinguish an aborted answer/,
  },
  {
    breaks: 'Pi detail drops visible custom-role messages',
    file: 'src/shared/pi-transcript.mjs',
    from: " || (e.type === 'message' && e.message?.role === 'custom')",
    to: '',
    expect: /missing visible correction/,
  },
];
