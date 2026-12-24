import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));

/** Identify the helper by its sources, not the package version. macOS ties permissions to the exact build.
 * @param {string[][]} files Names and packaged paths. */
export function digest(files) {
  const hash = createHash('sha256');
  for (const [name, path] of files) hash.update(name).update(createHash('sha256').update(readFileSync(path)).digest());
  return hash.digest('hex');
}

/** @param {string} app */
export function installedSource(app) {
  const dir = lstatSync(app, { throwIfNoEntry: false });
  if (!dir) return '';
  const stamp = join(app, app.endsWith('.app') ? 'Contents/Resources' : '', 'bitter-pi-source');
  const source = dir.isDirectory() && existsSync(stamp) && readFileSync(stamp, 'utf8');
  if (!source) throw Error(`Bitter Pi can’t verify that it installed ${app}. To install Bitter Computer here, move the existing copy to another location first.`);
  return source;
}

/** Verify ownership again after preparing the replacement. Both directories are on the same volume.
 * @param {string} app @param {string} stage @param {string} previous */
export function replace(app, stage, previous) {
  if (installedSource(app) !== previous) throw Error(`${app} changed during setup. Run setup again.`);
  const old = join(stage, 'old');
  if (previous) renameSync(app, old);
  try {
    renameSync(join(stage, basename(app)), app);
  } catch (e) {
    if (previous) renameSync(old, app);
    throw e;
  }
}
