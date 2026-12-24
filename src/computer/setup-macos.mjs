import { execFile } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digest, installedSource, replace, root } from './install.mjs';

/** @typedef {(file: string, args: string[]) => Promise<string>} Run */

/** Use Apple's tools, whatever else is on the user's PATH. @type {Run} */
export async function system(file, args) {
  const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  return (await promisify(execFile)(file, args, { env, maxBuffer: 2 ** 28 })).stdout.trim();
}

function sourceDigest() {
  const files = globSync(['LICENSE', 'src/browser/extension/icons/{128,16,32,on-16,on-32,off-16,off-32}.png',
    'computer/macos/{Info.plist,Makefile,Package.swift}', 'computer/macos/Sources/**/*.swift'], { cwd: root }).sort();
  return digest(files.map(file => [file, join(root, file)]));
}

/**
 * Install, update and open the helper in ~/Applications, or remove it. Nothing here grants access.
 * @param {'open' | 'uninstall'} action
 * @param {Run} run Tests replace the system commands.
 * @param {(message: string) => void} [progress]
 * @returns {Promise<string>}
 */
export async function macSetup(action, run = system, progress = message => { if (process.stderr.isTTY) console.error(message); }) {
  const home = realpathSync(homedir());
  const applications = join(home, 'Applications');
  const app = join(applications, 'Bitter Computer.app');

  const installed = installedSource(app);

  /** Whether any copy is running. They all share one grant and socket. */
  const running = () => run('/usr/bin/pgrep', ['-x', '-U', String(process.getuid?.()), 'BitterComputer']).then(() => true, error => {
    if (error.code === 1) return false;
    throw error;
  });
  const grant = join(home, 'Library/Application Support/bitter-computer/grant');
  const busy = async () => await running() || existsSync(grant);

  if (action === 'uninstall') {
    if (!installed) return 'Bitter Computer isn’t installed.';
    if (await busy()) throw Error('Bitter Computer is running or has a saved access grant. Open it, turn Desktop access off and quit, then uninstall again.');
    rmSync(app, { recursive: true });
    return 'Bitter Computer is uninstalled. If System Settings still lists it under Privacy & Security, remove it there.';
  }

  const source = sourceDigest();
  if (source === installed) {
    await run('/usr/bin/open', [app]);
    return 'Bitter Computer is open. Choose a duration and turn on Desktop access.';
  }

  const deferred = 'Bitter Computer is open, but an update is waiting. Turn Desktop access off and quit the app, then open Computer again to update.';
  if (await busy()) {
    if (!installed) throw Error(`Another copy of Bitter Computer is running or has a saved access grant. Turn its access off and quit it first. If that copy is gone, delete ${grant}`);
    await run('/usr/bin/open', [app]);
    return deferred;
  }
  // Darwin 23 is macOS 14.
  if (process.platform === 'darwin' && parseInt(release()) < 23) throw Error('Bitter Computer needs macOS 14 or later.');
  try {
    await run('/usr/bin/xcode-select', ['-p']);
  } catch {
    throw Error('Bitter Computer is built on this Mac and needs Apple’s Command Line Tools. Run xcode-select --install, then open Computer again.');
  }

  progress('Building Bitter Computer on this Mac. This can take a few minutes…');
  mkdirSync(applications, { recursive: true });
  // On the same volume as the app, so replacing it is a rename.
  const stage = mkdtempSync(join(applications, '.bitter-computer-'));
  try {
    try {
      await run('/usr/bin/make', ['-C', join(root, 'computer/macos'), 'app', `OUT=${stage}`, 'ARCHS=', `SOURCE=${source}`]);
    } catch (e) {
      const { message, stdout = '', stderr = '' } = /** @type {Error & { stdout?: string, stderr?: string }} */ (e);
      throw Error(`Can’t build Bitter Computer.\n${`${stdout}\n${stderr}`.trim().slice(-4000) || message}`);
    }
    const next = join(stage, 'Bitter Computer.app');
    await run('/usr/bin/codesign', ['--verify', '--strict', next]);
    // Someone may have opened a copy during the build.
    if (await busy()) {
      if (installed) return deferred;
      throw Error('Another copy of Bitter Computer was opened during the build. Quit it, then open Computer again.');
    }
    replace(app, stage, installed);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  await run('/usr/bin/open', [app]);
  return `Bitter Computer is ${installed ? 'updated' : 'installed'} and open. `
    + `Allow its macOS permissions in the window, then choose a duration and turn on Desktop access.`
    + (installed ? ' macOS ties these permissions to the exact build. If System Settings already lists Bitter Computer, remove that entry first.' : '');
}
