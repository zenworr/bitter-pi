import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

const home = mkdtempSync(join(tmpdir(), 'bitter-pi-tests-'));
process.once('exit', () => rmSync(home, { recursive: true, force: true }));
export default defineConfig({
  test: {
    include: ['test/agents/**/*.test.ts'],
    maxWorkers: 3,
    env: { HOME: home, PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'), PI_OFFLINE: '1' },
    // The test provider and the child runtime must use the same Pi registry.
    server: { deps: { inline: [/@earendil-works\/pi-/] } },
  },
  resolve: { dedupe: ['@earendil-works/pi-ai'] },
});
