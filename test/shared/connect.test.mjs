import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../bin/bitter-pi.mjs', import.meta.url));

test('help and invalid arguments do not need ssh; a missing ssh is named', async () => {
  const call = (...args) => exec(process.execPath, [cli, 'connect', ...args], { env: { PATH: '/nonexistent' } });
  for (const flag of ['--help', '-h']) assert.match((await call(flag)).stdout, /^Usage: bitter-pi connect HOST \[computer\|browser\]/);
  for (const args of [[], ['-oProxyCommand=true'], ['host', 'both'], ['host', 'browser', 'extra']]) {
    await assert.rejects(call(...args), e => e.code === 1 && e.stderr.startsWith('Usage: '));
  }
  await assert.rejects(call('host'), e => e.code === 1 && /Can’t find ssh.*OpenSSH client/.test(e.stderr));
});
