import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { getKeybindings } from '@earendil-works/pi-tui';
import { status } from './probe.mjs';

const eventBus = createEventBus();
const loader = new DefaultResourceLoader({
  cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR, eventBus,
  settingsManager: SettingsManager.inMemory(), noExtensions: true, noSkills: true,
  noContextFiles: true, additionalExtensionPaths: [process.argv[2]],
});

// One loader for the lifetime of the SDK host, with one request per revision.
for await (const _ of createInterface({ input: process.stdin })) {
  await loader.reload();
  const { extensions, errors, runtime } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const [jobs] = extensions;
  const sessionManager = SessionManager.inMemory();
  for (const start of jobs.handlers.get('session_start')) await start({}, { cwd: process.cwd(), isProjectTrusted: () => false, sessionManager });
  // Exercise the inspector on both sides, not just registration of /jobs.
  let inspector;
  await jobs.commands.get('jobs').handler('', {
    mode: 'tui', sessionManager,
    ui: { custom(build) {
      const view = build({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_, text) => text, bold: text => text }, getKeybindings());
      inspector = view.render(100).slice(-2);
      view.dispose();
    } },
  });
  const reply = status(eventBus, sessionManager.getSessionId());
  for (const stop of jobs.handlers.get('session_shutdown')) await stop({ reason: 'reload' });
  runtime.invalidate();
  assert.equal(status(eventBus, sessionManager.getSessionId()), '');
  console.log(JSON.stringify({ reply, inspector }));
}
