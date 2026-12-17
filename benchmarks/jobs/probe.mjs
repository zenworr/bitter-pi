// Loaded by Pi from the temporary agent directory in roots and children alike.
export default function probe(pi) {
  const p = globalThis.jobsBench;
  pi.on('tool_call', ({ toolName, input }) => {
    if (toolName === 'codemode') p.dispatch?.(input.code);
    if (toolName === 'sleep') p.sleeps++;
    if (toolName === 'mcp__fixture__replies') p.read?.();
  });
  pi.registerTool({ name: 'probe', label: 'Probe', description: 'Offline timed operation.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async execute(_, { id }) {
      await p.run(id);
      return { content: [{ type: 'text', text: `verified:${id}!` }], details: {} };
    },
  });
}
