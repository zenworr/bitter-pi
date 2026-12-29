import assert from 'node:assert/strict';
import test from 'node:test';
import archive from '../../extcheck/controls/archive-churn.mjs';
import history from '../../extcheck/controls/history-branches.mjs';
import steering from '../../extcheck/controls/nested-steering.mjs';
import { missedFinding } from '../../extcheck/lib/control.mjs';

test('cache controls require a failed limit, not a noisy measurement', () => {
  // Two attempts at hosted run 52487570398, before the small fixtures grew.
  for (const [scenario, controls, metric, readings] of [
    ['archive-churn', archive, 'export after changes, % of the first', ['62.99335174 at size 100', '55.23047429 at size 100']],
    ['history-branches', history, 'export after another prompt, % of a switch', ['58.20650614 at size 250']],
  ]) {
    const control = controls.find(c => c.exceeds === metric);
    const title = `${scenario}: "${metric}"`;
    const fail = { level: 'fail', title: `${title} is too high`, details: [] };
    for (const reading of readings) {
      const noisy = { level: 'unclear', title: `${title} varied too much to judge`, details: [`${reading}; the limit is 60`] };
      assert.ok(missedFinding(scenario, control, [noisy, { ...fail, title: `${scenario}: another failure` }]));
      assert.ok(missedFinding(scenario, control, [{ ...noisy, level: 'fail' }, { ...fail, level: 'unclear' }]));
      assert.equal(missedFinding(scenario, control, [noisy, fail]), undefined);
    }
  }
});

test('nested steering controls distinguish both waits from an unrelated timeout', () => {
  const scenario = 'nested-steering';
  const timeout = { level: 'unclear', title: `${scenario}: not measured`, details: ['timed out waiting for /Small suite complete/'] };
  for (const [i, wait] of ['active', 'next'].entries()) {
    const finding = { ...timeout, details: [...timeout.details, `check failed: ${wait} inbox wait blocked with correction queued`] };
    assert.ok(missedFinding(scenario, steering[i], [timeout]));
    assert.ok(missedFinding(scenario, steering[1 - i], [finding]));
    assert.equal(missedFinding(scenario, steering[i], [finding]), undefined);
  }
});
