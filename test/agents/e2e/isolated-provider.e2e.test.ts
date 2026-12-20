import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { relay, agentCall, project, runPrintMode, toolResults } from '../helpers/print-mode-runner.ts';

it('runs an isolated child on a provider registered only by a parent extension', async () => {
  const workspace = project({ rememberAgents: false });
  const extension = join(workspace.agentDir, 'parent-provider.ts');
  // No models.json, child extension or global registration can supply this model.
  writeFileSync(extension, `
    import { fauxAssistantMessage, fauxProvider, getCurrentTools } from '@earendil-works/pi-ai';
    export default function (pi) {
      const faux = fauxProvider({ provider: 'local-review', models: [{ id: 'reader' }] });
      faux.setResponses([({ messages }, _, __, model) => {
        const names = getCurrentTools(messages).map(t => t.name);
        return fauxAssistantMessage(model.provider + '/' + model.id + ': ' + names.join(','));
      }]);
      pi.registerProvider(faux.provider);
    }
  `);
  // Isolation must still suppress delegation, even though the profile opts in.
  workspace.profile('solo', 'isolated: true\nmodel: local-review/reader\ntools: read\nallowed_subagents: all');
  const call = agentCall({ subagent_type: 'solo', description: 'review', prompt: 'Review.', notify: false });
  // Pi refreshes availability asynchronously after native provider registration.
  const ready = Promise.withResolvers<void>();
  const run = await runPrintMode({
    workspace, extensionPaths: [extension],
    async duringTurn(parent) {
      await parent.modelRuntime.refresh({ allowNetwork: false });
      ready.resolve();
    },
    async respond(ctx) {
      await ready.promise;
      return relay(ctx,call);
    },
  });
  expect(run.results).toHaveLength(1);
  expect(run.waited[0]).toContain('"state":"completed"');
  expect(JSON.parse(run.responseText).results[0].result).toMatch(/local-review\/reader: read$/);
  expect(run.modelCalls).toBe(3); // Only the parent uses the default faux provider.
});
