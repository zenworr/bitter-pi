// Refresh the local view without loading Pi or incorporating any peer file.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { locations, refresh } from './archive.mjs';

const roots = locations();
mkdirSync(roots.cache, { recursive: true, mode: 0o700 });
const work = mkdtempSync(join(roots.cache, 'refresh-'));
try {
  const { count } = refresh(roots, work);
  console.log(`Rows exported: ${count}\nFile: ${join(roots.cache, 'local.jsonl')}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
