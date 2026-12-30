import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { listing } from '../shared/listing.mjs';
import { call, launch, open, wait, workspace } from './fixture.mjs';

async function execute({ session }, name, args = {}) {
  const ctx = session.extensionRunner.createToolContext('probe');
  return (await session.getToolDefinition(name).execute('probe', args, undefined, undefined, ctx)).structuredContent;
}

test('only granted roots expose Bash and stdin; their environment, logs and lifetime are independent', { timeout: 10000 }, async t => {
  const cwd = workspace();
  const { env } = process;
  process.env = { ...env, BP_MARK: 'ambient', NODE_V8_COVERAGE: cwd };
  t.after(() => { process.env = env; });
  const blue = { PATH: '/bin:/usr/bin', PROBE: 'blue' };
  const [a, b, c] = await Promise.all([blue, undefined, { ...blue, PROBE: 'red' }].map((localBash, i) =>
    open(t, { cwd, grants: { localBash }, jobsFirst: i > 0, respond: () => assert.fail('unexpected prompt') })));
  for (const root of [a, b, c]) {
    assert.equal(listing(await execute(root, 'processes'))[0].socket, undefined);
    const { properties } = root.session.getToolDefinition('job_run').parameters;
    assert.equal('command' in properties, root !== b);
    assert.equal('stdin' in properties, root !== b);
  }
  await assert.rejects(execute(b, 'job_run', { command: 'echo should-not-run' }), /JavaScript code only/);
  blue.PROBE = 'changed';
  await Promise.all([[a, 'blue'], [c, 'red']].map(async ([root, probe]) => {
    const command = 'printf "%s:%s:%s:%s:" "$PATH" "$PROBE" "${BP_MARK-unset}" "${NODE_V8_COVERAGE-unset}"; cat; exit 7';
    const { id } = await execute(root, 'job_run', { command, stdin: true });
    const read = async timeout_ms => (await execute(root, 'wait', { completionOf: id, timeout_ms })).results[0];
    await t.waitFor(async () => assert.equal((await read(0)).output, `/bin:/usr/bin:${probe}:unset:unset:`));
    await execute(root, 'send', { to: id, input: 'hello\n' });
    await execute(root, 'send', { to: id, input: null });
    const row = await read(5000);
    assert.equal(row.exitCode, 7);
    assert.equal(row.output, `/bin:/usr/bin:${probe}:unset:unset:hello\n`);
    assert.ok(existsSync(row.outputFile));
  }));
  const { id } = await execute(a, 'job_run', { command: 'cat', stdin: true });
  const [row] = (await execute(a, 'wait', { completionOf: id, timeout_ms: 0 })).results;
  await a.close();
  assert.equal(a.events.find(e => e.id === id && e.type === 'jobs:end').reason, 'cancelled');
  assert.equal(existsSync(row.outputFile), false);
});

for (const codemode of [false, true]) test(`delegated Bash without the direct bash tool (Code Mode: ${codemode})`, { timeout: 12000 }, async t => {
  const root = await open(t, {
    cwd: workspace(), grants: { localBash: { PATH: '/bin:/usr/bin', PROBE: 'computed' } },
    extensions: codemode ? [createCodemodeExtension({ models: false })] : [], codemode,
    respond({ stage, results, tools }) {
      assert.ok(!tools.includes('bash'));
      if (stage === 'root') return results.wait ?? (results.agent_run ? wait(results.agent_run) : call('agent_run', launch('leaf')));
      if (codemode) return results.codemode ?? call('codemode', { code: `
        const {id} = await tools.job_run({command:'printf "$PROBE"'});
        return (await tools.wait({completionOf:id})).results[0].output;` });
      return results.wait ?? (results.job_run ? wait(results.job_run) : call('job_run', { command: 'printf "$PROBE"' }));
    },
  });
  assert.match(await root.prompt(), /computed/);
});
