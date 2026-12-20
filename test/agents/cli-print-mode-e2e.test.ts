// Only the real CLI owns print-mode disposal and reports late extension errors on stderr.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const pkg = join(repo, 'node_modules/@earendil-works/pi-coding-agent');
const cli = join(pkg, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).bin.pi);
const agents = join(repo, 'extensions/agents.ts');
const provider = join(repo, 'test/agents/fixtures/cli-provider.ts');

function runPi(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'pi-cli-e2e-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, 'agent');
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ quietStartup: true }));

  // Pin the fixture even for prompt-less startup. The synthetic key is runtime-only.
  const flags = [
    '-ne', '--no-mcp', '-ns', '-np', '-nc', '--no-session', '-e', agents, '-e', provider,
    '--provider', 'faux', '--model', 'faux-1', '--api-key', 'offline-test-only', '-p',
  ];
  const run = spawnSync(process.execPath, [cli, ...flags, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
  });
  if (run.error) throw new Error(run.stderr || run.error.message, { cause: run.error });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).not.toMatch(/Extension error|stale|Unhandled|ERR_|No models available|No API key found/i);
  const shutdown = JSON.parse(readFileSync(join(cwd, 'shutdown.json'), 'utf8'));
  expect(shutdown.reason).toBe('quit');
  if (!args.length) expect(shutdown.calls).toBe(0);
  expect(readdirSync(agentDir, { recursive: true }).filter(f => f.endsWith('.jsonl'))).toEqual([]);
  return run;
}

it('pi -p boots Agents with no prompt and exits quietly', () => {
  const { stdout, stderr } = runPi();
  expect(stdout).toBe('');
  expect(stderr).not.toContain('[bitter-pi]');
}, 30_000);

it('pi -p stays alive until an otherwise idle wait times out', () => {
  expect(runPi('timed wait').stdout.trim()).toBe('WAIT_TOKEN_25');
}, 30_000);

it('explicit collection: prints the answer returned by wait', () => {
  const { stdout, stderr } = runPi('collect');
  expect(stdout.trim()).toBe('FG_TOKEN_31');
  expect(stderr).not.toContain('Waiting for background agents to finish');
}, 30_000);

it.each([
  ['delegate wait', 'WAIT_TOKEN_25'],
  ['background', 'BG_TOKEN_47'],
  ['nested', 'NESTED_TOKEN_58'],
])('%s: waits and prints the parent’s reaction to completion', (prompt, token) => {
  const { stdout, stderr } = runPi(prompt);
  expect(stderr).not.toContain('error');
  expect(stdout.trim()).toBe(token);
}, 30_000);

it('JSON: streams the parent’s initial reply and its follow-up after background completion', () => {
  const { stdout, stderr } = runPi('--mode', 'json', 'json');
  expect(stderr).not.toContain('error');
  const events = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const receipt = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'agent_run');
  const notices = events.filter(e => e.type === 'message_end' && e.message.role === 'custom'
    && e.message.customType === 'bitter-pi:mail');
  expect(notices.map(e => JSON.parse(e.message.content))).toMatchObject([
    {from:receipt.result.structuredContent.id, invocation:1, completion:{status:'completed',result:'JSON_TOKEN_84'}},
  ]);
  const replies = events.filter(e => e.type === 'message_end' && e.message.role === 'assistant');
  expect(replies.map(e => e.message.content[0])).toMatchObject([
    { type: 'toolCall', name: 'agent_run', arguments: { notify: true } },
    { type: 'text', text: 'started' },
    { type: 'text', text: 'JSON_TOKEN_84' },
  ]);
}, 30_000);
