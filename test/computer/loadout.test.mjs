import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { codeLoadout, ours } from '../../src/shared/loadout.ts';

const root = resolve(import.meta.dirname, '../..');
const tool = (name, path = `${root}/extensions/${name}.ts`) =>
  ({ name, description: name, sourceInfo: { path }, parameters: path === `${root}/extensions/${name}.ts` ? ours({}) : {},
    reachesTools: name === 'codemode' ? () => [] : undefined });

function hints(registered, active = registered.map(t => t.name), mode) {
  const pi = { getAllTools: () => registered, getSettings: () => ({ codemode: { mode } }) };
  const declared = registered.filter(t => active.includes(t.name));
  return ['browser', 'computer'].filter(name => active.includes(name))
    .map(name => codeLoadout(pi, name)({ declared })?.descriptions.codemode.split('\n').slice(1));
}
const code = { ...tool('codemode'), exposure: 'model-only',
  parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } };
const browser = tool('browser'), computer = tool('computer');
const cdp = 'tools.browser (CDP)';
const desktop = "Desktop: text(await describeTool('computer')); return await tools.computer({method:'capabilities'})  // image(shot) for captures";

test('Code Mode hints name exactly the active Bitter tools, whichever hook runs last', () => {
  assert.deepEqual(hints([code, browser, computer]), [[cdp, desktop], [cdp, desktop]]);
  assert.deepEqual(hints([computer, browser, code]), [[cdp, desktop], [cdp, desktop]]);
  assert.deepEqual(hints([code, browser, computer], ['codemode', 'computer']), [[desktop]]);
  assert.deepEqual(hints([code, browser, computer], ['codemode', 'browser']), [[cdp]]);
  assert.deepEqual(hints([code, browser, tool('computer', '/other/computer.ts')])[0], [cdp]);
  assert.deepEqual(hints([browser, computer]), [undefined, undefined]);
  assert.deepEqual(hints([code, browser, computer], undefined, 'only'), [undefined, undefined]);
});
