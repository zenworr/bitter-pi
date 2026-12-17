import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, toolResults, tools } from '../helpers/print-mode-runner.ts';

const server = fileURLToPath(new URL('../fixtures/e2e-mcp-stdio-server.mjs', import.meta.url));
const secret = 'mcp__fixture__secret';
const echo = 'mcp__fixture__echo';

it.each([true, false])('applies an exact MCP veto through real stdio (denied: %s)', async denied => {
  const workspace = project();
  workspace.profile('mcp-test', denied ? `tools: []\ndisallowed_tools: [${secret}]` : 'tools: []', 'Call the MCP tool.');
  writeFileSync(join(workspace.agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: [server], exposure: 'direct' } },
  }));
  const call = agentCall({ subagent_type: 'mcp-test', description: 'mcp', prompt: 'Call tools.', run_in_background: false });
  let declarations: string[] = [];
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => {
      const [first] = toolResults(ctx, secret);
      if (first === undefined) {
        declarations = tools(ctx);
        return fauxToolCall(secret, {});
      }
      const [second] = toolResults(ctx, echo);
      if (second === undefined) return fauxToolCall(echo, { text: 'hello' });
      return `SECRET=[${first}] ECHO=[${second}]`;
    }),
  });
  const [report] = run.results;
  expect(report).toContain('ECHO=[echo: hello]');
  expect(declarations).toContain(echo);
  expect(declarations.includes(secret)).toBe(!denied);
  if (denied) expect(report).toContain('SECRET=[Tool ' + secret + ' not found]');
  else expect(report).toContain('SECRET=[secret: called]');
});
