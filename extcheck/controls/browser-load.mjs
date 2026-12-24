export default [
  {
    breaks: 'clicks are sent again after a lost connection',
    file: 'src/browser/index.ts',
    from: 'raw = await reply.promise;',
    to: `raw = await reply.promise.catch(e => {
            if (!/disconnected/.test(String(e))) throw e;
            const retry = Promise.withResolvers<string | Buffer>();
            pending.set(id, retry);
            if (!socket) void listen(socket = createConnection(schema.socket));
            socket.write(payload);
            return retry.promise;
          });`,
    expect: /no click replayed/,
  },
  {
    breaks: 'events after the last reply in a chunk are lost',
    file: 'src/browser/index.ts',
    from: 'if (events !== undefined && data.length > logged) writeFileSync(events, data.subarray(logged));',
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
