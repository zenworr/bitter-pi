import assert from 'node:assert/strict';
import { scope, plan } from './ci.mjs';

for (const path of ['package-lock.json', '.github/workflows/ci.yml', 'extcheck/lib/shared.ts', 'sdk/pack.mjs', 'new/file'])
  assert.equal(scope(['README.md', path]), 'full');
assert.equal(scope([]), 'full');
assert.equal(scope(['README.md', 'screenshots/architecture.svg']), 'docs');
assert.equal(scope(['docs/sdk.md']), 'examples');
assert.equal(scope(['src/computer/reference/protocol.md']), 'routine');
const paths = ['docs/sdk.md', 'src/archive/index.ts'];
const small = plan(scope(paths), paths);
assert.equal(small.extcheck.length, 9);
assert.equal(small.platform.length, 1);
assert.ok(plan('routine', ['extcheck/history.ts']).extcheck.some(x => x.suite === 'controls'));
assert.ok(plan('routine', ['src/browser/extension/icons/a.png']).platform.some(x => x.suite === 'native'));
const full = plan('full', []);
assert.equal(full.extcheck.length, 15);
assert.equal(full.platform.length, 6);
assert.deepEqual(full.performance, ['normal', 'big']);
assert.ok(full.extcheck.every(x => ['sdk', 'scenarios', 'controls'].includes(x.suite)));
for (const os of ['macos-26-intel', 'macos-15']) {
  const mac = full.platform.filter(p => p.os === os);
  for (const check of ['native', 'browser', 'jobs', 'pack', 'tests'])
    assert.equal(mac.filter(p => p[check]).length, 1, `${os}: ${check}`);
}
assert.ok(plan('routine', ['src/browser/index.ts']).platform.some(p => p.browser && !p.jobs));
assert.equal(plan('routine', ['src/agents/index.ts']).platform.some(p => p.browser || p.native), false);
