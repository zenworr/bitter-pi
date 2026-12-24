export default [
  {
    breaks: 'input shares its connection with reads',
    file: 'src/computer/index.ts',
    from: `if (method === 'input') return input =`,
    to: `if (method === 'never') return input =`,
    expect: /a read outlived the input connection/,
  },
  {
    breaks: 'input is sent again after its connection closes',
    file: 'src/computer/index.ts',
    from: 'return await reply.promise;',
    to: `return await reply.promise.catch(e => {
        if (method !== 'input' || signal?.aborted) throw e;
        return connection(method).request(id, line).promise;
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
];
