export default [
  {
    breaks: 'a direct listing returns all keys inline',
    file: 'extensions/store.ts',
    from: 'if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) {',
    to: 'if (false) {',
    expect: /large listing leaked into context/,
  },
  {
    breaks: 'the store file reverses commit order',
    file: 'extensions/store.ts',
    from: 'files.write(structuredContent, signal)',
    to: 'files.write(structuredContent.toReversed(), signal)',
    expect: /reordered or miscounted store entries/,
  },
];
