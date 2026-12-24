import assert from 'node:assert/strict';
import { test } from 'node:test';
import browser from '../../src/browser/index.ts';
import computer from '../../src/computer/index.ts';

for (const [name, register] of Object.entries({ browser, computer })) {
  test(`${name}: blocked or cancelled nested calls cannot hide a later direct result`, async () => {
    const hooks = {};
    let tool;
    register({
      on(event, handler) { hooks[event] = handler; },
      registerTool(definition) { tool = definition; },
      events: { emit() {} },
    });
    const ctx = { sessionManager: { getSessionId: () => 's' } };
    const run = new AbortController();
    hooks.agent_start({}, run);
    const start = (parentToolCallId, toolName = name) =>
      hooks.tool_execution_start({ toolName, toolCallId: 'opaque/7', parentToolCallId });
    const schema = () => tool.execute('opaque/7', { method: 'schema' }, undefined, undefined, ctx);
    start('parent'); // blocked before execute
    start(undefined);
    assert.equal((await schema()).content[0].type, 'text');
    start('parent', 'other');
    assert.equal((await schema()).content[0].type, 'text');
    start('parent');
    assert.deepEqual((await schema()).content, []);
    assert.equal((await schema()).content[0].type, 'text');
    start('parent'); // aborted before execute, without waiting for settlement
    run.abort();
    hooks.agent_start({}, new AbortController());
    assert.equal((await schema()).content[0].type, 'text');
    hooks.agent_settled();
  });
}
