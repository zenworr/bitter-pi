import assert from 'node:assert/strict';
import { test } from 'node:test';
import computer from '../../src/computer/index.ts';
import { run } from '../../src/computer/setup.mjs';

test('setup accepts only explicit local actions; help does not require a desktop', async () => {
  assert.match(await run(['--help']), /bitter-pi computer .*uninstall/);
  for (const args of [['on'], ['open', 'uninstall'], ['--help', 'open']]) {
    await assert.rejects(run(args), /Usage:/);
  }
});

test('SSH takes precedence over a display; headless Linux points back to the desktop', async t => {
  t.mock.property(process, 'env', { SSH_CONNECTION: 'ssh', WAYLAND_DISPLAY: 'wayland-0' });
  assert.match(await run([]), /Desktop access is on.*immediately.*bitter-pi connect HOST computer/s);
  if (process.platform === 'linux') {
    delete process.env.SSH_CONNECTION;
    delete process.env.WAYLAND_DISPLAY;
    assert.match(await run([]), /KDE Plasma.*GNOME on Wayland.*Python 3\.13.*bitter-pi connect HOST computer/s);
  }
});

test('/computer sends setup help and errors only to the human', async () => {
  const commands = {}, tools = [], messages = [];
  computer({ on() {}, registerTool(tool) { tools.push(tool.name); },
    registerCommand(name, command) { commands[name] = command; } });
  assert.deepEqual(tools, ['computer']);
  const ctx = { hasUI: true, mode: 'tui', ui: { setStatus() {}, notify: (...args) => messages.push(args) } };
  await assert.rejects(commands.computer.handler('', { ...ctx, mode: 'rpc' }), /interactive Pi/);
  await assert.rejects(commands.computer.handler('', { ...ctx, hasUI: false }), /interactive Pi/);
  await commands.computer.handler(' --help ', ctx);
  await commands.computer.handler('open   on', ctx);
  const usage = await run(['--help']);
  assert.deepEqual(messages, [[usage, 'info'], [usage, 'error']]);
});
