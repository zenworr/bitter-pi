import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, tools } from '../helpers/print-mode-runner.ts';

it('enforces ext: on turn one for model calls and ctx.executeTool, without bypassing other hooks', async () => {
  const workspace = project({ rememberAgents: false });
  const fixture = (name: string) => join(import.meta.dirname, '../fixtures', name);
  const relay = join(workspace.agentDir, 'relay.mjs');
  writeFileSync(relay, `
    export default function (pi) {
      let exposure;
      const observed = [];
      pi.on('before_agent_start', () => {
        exposure = pi.getAllTools().find(t => t.name === 'beta_tool')?.exposure;
        pi.setActiveTools([...pi.getActiveTools(), 'beta_tool']);
      });
      pi.on('tool_call', e => {
        if (e.toolName === 'alpha_read') observed.push(e.parentToolCallId ? 'nested' : 'direct');
      });
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Try both tools.', parameters: { type: 'object', properties: {} },
        async execute(_id, _args, _signal, _update, ctx) {
          const allowed = await ctx.executeTool('alpha_read', {});
          const denied = await ctx.executeTool('beta_tool', {});
          return { content: [{ type: 'text', text: JSON.stringify({ exposure, observed, allowed, denied }) }] };
        },
      });
    }
  `);
  const extensions = [fixture('ext-alpha.mjs'), fixture('ext-beta.mjs'), relay];
  workspace.profile('veto', 'tools: [ext:ext-alpha.mjs, ext:relay.mjs]\nextensions: ' + JSON.stringify(extensions));
  const call = agentCall({ subagent_type: 'veto', description: 'scope', prompt: 'Try both.', run_in_background: false });
  let declarations: string[] = [];
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => {
      const results = ctx.messages.flatMap(m => m.role === 'toolResult'
        ? [{ name: m.toolName, error: m.isError, text: contentText(m.content) }] : []);
      if (results.length) return JSON.stringify(results);
      declarations = tools(ctx);
      return ['alpha_read', 'beta_tool', 'relay'].map(name => fauxToolCall(name, {}));
    }),
  });
  expect(run.results[0]).toContain('Status: completed');
  expect(declarations.sort()).toEqual(['alpha_read', 'alpha_write', 'relay']);
  const results = JSON.parse(run.responseText.split('\n').at(-1)!);
  expect(results).toMatchObject([
    { name: 'alpha_read', error: false, text: 'alpha_read' },
    { name: 'beta_tool', error: true, text: 'Tool beta_tool not found' },
    { name: 'relay', error: false },
  ]);
  expect(JSON.parse(results[2].text)).toMatchObject({
    exposure: 'hidden', observed: ['direct', 'nested'],
    allowed: { isError: false, result: { content: [{ type: 'text', text: 'alpha_read' }] } },
    denied: { isError: true, result: { content: [{ type: 'text', text: 'Tool beta_tool not found' }] } },
  });
});
