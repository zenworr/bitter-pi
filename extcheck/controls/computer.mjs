export default [
  {
    breaks: 'input shares its connection with reads',
    file: 'src/computer/index.ts',
    from: `let target = method === 'input' ? input : shared;`,
    to: `let target = shared;`,
    expect: /two connections for each agent and the lead/,
  },
  {
    breaks: 'input is sent again after its connection closes',
    file: 'src/computer/index.ts',
    from: 'return await reply.promise;',
    to: `return await reply.promise.catch(e => {
        if (method !== 'input' || signal?.aborted) throw e;
        return (input?.closed ? connect(method) : input).request(id, line).promise;
      });`,
    expect: /each batch sent exactly once/,
  },
  {
    breaks: 'the event log hides a lost connection',
    file: 'src/computer/index.ts',
    from: `() => record('{"method":"disconnect"}\\n')`,
    to: '() => {}',
    expect: /log ends with the disconnect/,
  },
  {
    breaks: 'a subscription error hides the event log',
    file: 'src/computer/index.ts',
    from: '\\nEvent log: ${log.path}',
    to: '',
    expect: /partial subscription exposes the recorded event/,
  },
];
