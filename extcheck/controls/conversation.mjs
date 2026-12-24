export default [
  {
    breaks: 'a new message replaces the paused preview',
    file: 'src/agents/conversation.ts',
    from: 'if (following && changed) {',
    to: 'if (changed) {',
    expect: /Tool result .*2–22|sample 2: verified/,
  },
];
