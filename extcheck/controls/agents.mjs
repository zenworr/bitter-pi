export default [
  {
    breaks: 'closing stdin adds a newline to each job',
    file: 'src/jobs/run.cjs',
    from: 'closed(); pipe.end(); return;',
    to: "closed(); pipe.end('\\n'); return;",
    expect: /job result/,
  },
];
