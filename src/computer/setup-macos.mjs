import { execFile } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
  const files = globSync(['LICENSE', 'src/browser/extension/bitter-pi.svg',
    'src/browser/extension/icons/{128,16,32,on-16,on-32,off-16,off-32}.png',
    'computer/macos/{Info.plist,Makefile,Package.swift}', 'computer/macos/Sources/**/*.swift'], { cwd: root }).sort();
  return digest(files.map(file => [file, join(root, file)]));
}

/**
 * Install, update and open the helper in ~/Applications, or remove it. Nothing here grants access.
 * @param {'open' | 'uninstall'} action
 * @param {Run} run Tests replace the system commands.
 * @param {(message: string) => void} [progress]
 * @param {AbortSignal} [signal] Stops the progress timer. A build in flight still finishes, installs and opens.
 * @returns {Promise<string>}
 */
export async function macSetup(action, run = system, progress, signal) {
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

  if (action === 'uninstall') {
    if (!installed) return 'Bitter Pi couldn’t find its copy of Bitter Computer. Saved access hasn’t changed.';
    if (await running()) throw Error('Choose Quit in Bitter Computer, then run the uninstall command again.');
    rmSync(grant, { force: true });
    rmSync(app, { recursive: true });
    return 'Removed Bitter Computer and cleared saved desktop access for this account.\n\n' +
      'In System Settings → Privacy & Security, remove Bitter Computer from\n' +
      'Screen Recording and Accessibility (or System & App Protection Override).';
  }

  const source = sourceDigest();
  if (source === installed) {
    await run('/usr/bin/open', [app]);
    return 'Asked macOS to open Bitter Computer.\nCheck Desktop access in the app to see whether sharing is on.';
  }

  const deferred = 'Bitter Computer is running.\nTo update it, choose Quit in the app and run this command again.';
  if (await running()) {
    if (!installed) throw Error('Another copy of Bitter Computer is running. Choose Quit in that copy, then run setup again.');
    await run('/usr/bin/open', [app]);
    return deferred;
  }
  // Darwin 23 is macOS 14.
  if (process.platform === 'darwin' && parseInt(release()) < 23) throw Error('Bitter Computer needs macOS 14 or later.');
  try {
    await run('/usr/bin/xcode-select', ['-p']);
  } catch {
    throw Error('To build Bitter Computer on this Mac, install Apple’s Command Line Tools. Run xcode-select --install in Terminal, then run setup again.');
  }

  mkdirSync(applications, { recursive: true });
  // On the same volume as the app, so replacing it is a rename.
  const stage = mkdtempSync(join(applications, '.bitter-computer-'));
  const terminal = !progress && process.stderr.isTTY;
  if (terminal) progress = message => { process.stderr.write(`\r\x1b[2K${message}`); };
  const start = performance.now();
  const elapsed = () => {
    const seconds = Math.floor((performance.now() - start) / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  };
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  let frame = 0;
  let phase = 'Building';
  const tick = () => {
    if (signal?.aborted) clearInterval(timer);
    if (!progress) return;
    const prefix = phase === 'Building' ? `${frames[frame++ % frames.length]} ` : '';
    const time = elapsed();
    const line = `${prefix}${phase} Bitter Computer… ${time}`;
    // Pi truncates its footer; a wrapped CLI line would survive the next erase.
    const width = (terminal ? process.stderr : process.stdout).columns || 80;
    try {
      progress(line.length <= width ? line : `${prefix}${phase}… ${time}`.slice(0, width));
    } catch {
      // Losing the display must not crash the process from the timer or replace the build's own result.
      progress = undefined;
      clearInterval(timer);
    }
  };
  const timer = progress && setInterval(tick, 500);
  try {
    tick();
    try {
      await run('/usr/bin/make', ['-C', join(root, 'computer/macos'), 'app', `OUT=${stage}`, 'ARCHS=', `SOURCE=${source}`]);
    } catch (e) {
      const { message, stdout = '', stderr = '' } = /** @type {Error & { stdout?: string, stderr?: string }} */ (e);
      throw Error(`Can’t build Bitter Computer.\n${`${stdout}\n${stderr}`.trim().slice(-4000) || message}`);
    }
    phase = 'Installing';
    tick();
    const next = join(stage, 'Bitter Computer.app');
    await run('/usr/bin/codesign', ['--verify', '--strict', next]);
    // Someone may have opened a copy during the build.
    if (await running()) {
      if (installed) return deferred;
      throw Error('Another copy of Bitter Computer was opened during the build. Choose Quit in that copy, then run setup again.');
    }
    replace(app, stage, installed);
    phase = 'Opening';
    tick();
    await run('/usr/bin/open', [app]);
  } finally {
    clearInterval(timer);
    rmSync(stage, { recursive: true, force: true });
    if (terminal) process.stderr.write('\r\x1b[2K');
  }
  const steps = [
    ...(installed ? [`macOS permissions may not carry over.
   Open System Settings → Privacy & Security.
   Check both permissions listed below.
   Remove old Bitter Computer entries before approving the new app.`] : []),
    `In Bitter Computer, click Allow… for the permissions you need.
   Screen Recording lets agents see every display.
   Accessibility (or System & App Protection Override) lets agents
   read app text, click and type.
   With Desktop access switched on, permissions can take effect immediately.`,
    'To start sharing, choose a duration and turn on Desktop access.',
  ];
  return `Bitter Computer is ${installed ? 'updated' : 'installed'} in ${elapsed()}. Asked macOS to open it.\n\n`
    + steps.map((step, i) => `${i + 1}. ${step}`).join('\n\n');
}
