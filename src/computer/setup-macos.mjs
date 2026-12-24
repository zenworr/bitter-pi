import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** @typedef {(file: string, args: string[]) => Promise<string>} Run */

/** Use Apple's tools, whatever else is on the user's PATH. @type {Run} */
export async function system(file, args) {
  const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  return (await promisify(execFile)(file, args, { env, maxBuffer: 2 ** 28 })).stdout.trim();
}

/** Identify the helper by its sources, not the package version. macOS ties permissions to the exact build. */
function sourceDigest() {
  const files = globSync(['LICENSE', 'src/browser/extension/icons/*.png',
    'computer/macos/{Info.plist,Makefile,Package.swift}', 'computer/macos/Sources/**/*.swift'], { cwd: root }).sort();
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file}\0`).update(createHash('sha256').update(readFileSync(join(root, file))).digest());
  return hash.digest('hex');
}

/**
 * Install, update and open the helper in ~/Applications, describe it or remove it. Nothing here grants access.
 * @param {'open' | 'status' | 'uninstall'} action
 * @param {Run} run Tests replace the system commands.
 * @returns {Promise<string>}
 */
export async function macSetup(action, run = system) {
  const home = realpathSync(homedir());
  const applications = join(home, 'Applications');
  const app = join(applications, 'Bitter Computer.app');
  const state = join(home, 'Library/Application Support/bitter-computer');
  const runtime = join(home, 'Library/Caches/bitter-computer');

  const installed = lstatSync(app, { throwIfNoEntry: false });
  // Only builds made here have this file. It identifies their sources.
  const stamp = join(app, 'Contents/Resources/source');
  const source = installed?.isDirectory() && existsSync(stamp) ? readFileSync(stamp, 'utf8') : '';
  if (installed && !source) throw Error(`${app} wasn’t installed by Bitter Pi. Move it away first.`);
  const digest = sourceDigest();

  /** The path of any running copy. They all share one grant and socket. */
  async function running() {
    const pids = await run('/usr/bin/pgrep', ['-x', '-U', String(process.getuid?.()), 'BitterComputer']).catch(error => {
      if (error.code === 1) return '';
      throw error;
    });
    return pids && run('/bin/ps', ['-ww', '-o', 'comm=', '-p', pids.split('\n')[0]]);
  }
  const grant = join(state, 'grant');
  const busy = async () => await running() || existsSync(grant);

  if (action === 'status') {
    const copy = await running();
    return [
      !installed ? 'Bitter Computer isn’t installed. Open Computer to build and install it.'
        : `Bitter Computer is installed: ${app}`,
      installed && source !== digest && 'An update is ready. Open Computer to install it.',
      copy ? `Running: ${copy}` : 'Not running.',
      existsSync(join(runtime, 'control.sock')) && copy ? 'Desktop access is on.'
        : existsSync(grant) ? 'Desktop access is paused. Its grant is saved.' : 'Desktop access is off.',
    ].filter(Boolean).join('\n');
  }

  if (action === 'uninstall') {
    if (!installed) return 'Bitter Computer isn’t installed.';
    if (await busy()) throw Error('Bitter Computer is running or has a saved access grant. Open it, turn Desktop access off and quit, then uninstall again.');
    rmSync(state, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
    // Last, so that a failed uninstall can be repeated.
    rmSync(app, { recursive: true });
    return 'Bitter Computer is uninstalled. If System Settings still lists it under Privacy & Security, remove it there.';
  }

  if (source === digest) {
    await run('/usr/bin/open', [app]);
    return 'Bitter Computer is open. Choose a duration and turn on Desktop access.';
  }

  const deferred = 'Bitter Computer is open, but an update is waiting. Turn Desktop access off and quit the app, then open Computer again to update.';
  if (await busy()) {
    if (!installed) throw Error(`Another copy of Bitter Computer is running or has a saved access grant. Turn its access off and quit it first. If that copy is gone, delete ${grant}`);
    await run('/usr/bin/open', [app]);
    return deferred;
  }
  try {
    await run('/usr/bin/xcode-select', ['-p']);
  } catch {
    throw Error('Bitter Computer is built on this Mac and needs Apple’s Command Line Tools. Run xcode-select --install, then open Computer again.');
  }

  const build = mkdtempSync(join(tmpdir(), 'bitter-computer-'));
  mkdirSync(applications, { recursive: true });
  // On the same volume as the app, so replacing it is a rename.
  const stage = mkdtempSync(join(applications, '.bitter-computer-'));
  try {
    try {
      await run('/usr/bin/make', ['-C', join(root, 'computer/macos'), 'app', `OUT=${build}`, 'ARCHS=', `SOURCE=${digest}`]);
    } catch (e) {
      const { message, stdout = '', stderr = '' } = /** @type {Error & { stdout?: string, stderr?: string }} */ (e);
      throw Error(`Can’t build Bitter Computer.\n${`${stdout}\n${stderr}`.trim().slice(-4000) || message}`);
    }
    const next = join(stage, 'new.app');
    const old = join(stage, 'old.app');
    await run('/usr/bin/ditto', [join(build, 'Bitter Computer.app'), next]);
    await run('/usr/bin/codesign', ['--verify', '--strict', next]);
    // Someone may have opened a copy during the build.
    if (await busy()) {
      if (installed) return deferred;
      throw Error('Another copy of Bitter Computer was opened during the build. Quit it, then open Computer again.');
    }
    if (installed) renameSync(app, old);
    try {
      renameSync(next, app);
    } catch (e) {
      if (installed) renameSync(old, app);
      throw e;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(build, { recursive: true, force: true });
  }
  await run('/usr/bin/open', [app]);
  return `Bitter Computer is ${installed ? 'updated' : 'installed'} and open. `
    + `Allow its macOS permissions in the window, then choose a duration and turn on Desktop access.`
    + (installed ? ' macOS ties these permissions to the exact build. If System Settings already lists Bitter Computer, remove that entry first.' : '');
}
