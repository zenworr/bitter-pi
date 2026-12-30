import { homedir } from 'node:os';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

// /tmp and XDG_RUNTIME_DIR are often tmpfs. Logs and multi-GB transcripts
// belong on the user's cache volume. Each lifetime gets a private directory.
export function privateDir(name: string) {
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'bitter-pi');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(base, name + '-'));
};
