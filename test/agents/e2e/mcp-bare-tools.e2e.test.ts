import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, toolResults } from '../helpers/print-mode-runner.ts';

const server = fileURLToPath(new URL('../fixtures/e2e-mcp-stdio-server.mjs', import.meta.url));
const secret = 'mcp__fixture__secret';
const echo = 'mcp__fixture__echo';

it.each([echo, 'mcp__fixture'])('enforces tools: %s against a real stdio MCP server', async allowed => {
  const workspace = project();
  workspace.profile('mcp-test', 'tools: ' + allowed, 'Call the MCP tool.');
  writeFileSync(join(workspace.agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: [server], exposure: 'direct' } },
  }));
  const call = agentCall({ subagent_type: 'mcp-test', description: 'mcp', prompt: 'Call tools.', run_in_background: false });
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => {
      const [first] = toolResults(ctx, secret);
      if (first === undefined) return fauxToolCall(secret, {});
      const [second] = toolResults(ctx, echo);
      if (second === undefined) return fauxToolCall(echo, { text: 'hello' });
      return `SECRET=[${first}] ECHO=[${second}]`;
    }),
  });
  const [report] = run.results;
  expect(report).toContain('ECHO=[echo: hello]');
  if (allowed === echo) expect(report).not.toContain('secret: called');
  else expect(report).toContain('SECRET=[secret: called]');
});
