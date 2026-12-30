export default [
  {
    breaks: 'clicks are sent again after a lost connection',
    file: 'src/browser/index.ts',
    from: `raw = await target.request(id, payload, deadline);`,
    to: `raw = await target.request(id, payload, deadline).catch(e => {
          if (!/disconnected/.test(String(e))) throw e;
          return open(ctx.sessionManager.getSessionId()).request(id, payload, deadline);
        });`,
    expect: /no click replayed/,
  },
  {
    breaks: 'events after the last reply in a chunk are lost',
    file: 'src/browser/index.ts',
    from: 'if (events !== undefined && data.length > logged) record(events, data.subarray(logged));',
    to: '',
    expect: /every event once and in order|agent events/,
  },
  {
    breaks: 'result files outlive the run',
    file: 'src/browser/index.ts',
    from: 'if (folder) rmSync(folder, { recursive: true, force: true });',
    to: '',
    expect: /result and event files removed/,
  },
];
