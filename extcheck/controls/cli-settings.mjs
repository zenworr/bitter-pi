export default [
  {
    breaks: 'default -edit vetoes an explicit --tools selection in the worker',
    file: 'src/shared/execution.ts',
    from: 'if (allowlist.some(pattern => matches(name, pattern))) deny.delete(name);',
    to: '',
    expect: /worker selection:/,
  },
  {
    breaks: 'job_run omits the shell settings distinction',
    file: 'src/jobs/index.ts',
    from: 'Ignores shellPath and shellCommandPrefix.',
    to: '',
    expect: /missing job shell distinction/,
  },
];
