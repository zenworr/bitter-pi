export default [
  {
    breaks: 'a failed send hides possible partial delivery',
    file: 'src/jobs/run.cjs',
    from: 'if (error) reject(Error(`${error.message}. Some input may already have reached the job.`, { cause: error }));',
    to: 'if (error) reject(error);',
    expect: /broken pipe did not warn of partial delivery/,
  },
  {
    breaks: 'text-only turns hide outstanding work',
    file: 'src/session/meter.ts',
    from: 'work(read?.())',
    to: 'work(tools ? read?.() : undefined)',
    expect: /a text-only turn lost its snapshot/,
  },
];
