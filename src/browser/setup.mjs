import { execFile } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('.', import.meta.url));
const python = '/usr/bin/python3';
/** @param {string} path */
const json = path => JSON.parse(readFileSync(path, 'utf8'));

// Map each registration directory to the browsers that read it.
function discover() {
  const mac = process.platform === 'darwin';
  const base = mac ? join(homedir(), 'Library/Application Support') : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const brave = 'BraveSoftware/Brave-Browser';
  const found = new Map();
  for (const [name, data, registration = data] of [
    ['Chrome', mac ? 'Google/Chrome' : 'google-chrome'],
    ['Chromium', mac ? 'Chromium' : 'chromium'],
    // Brave on macOS reads Chrome's registrations.
    ['Brave', brave, mac ? 'Google/Chrome' : brave],
    ['Edge', mac ? 'Microsoft Edge' : 'microsoft-edge'],
  ]) {
    // Other apps create these directories to register their own helpers. Only the browser writes Local State.
    if (!existsSync(join(base, data, 'Local State'))) continue;
    const root = join(base, registration);
    found.set(root, [...found.get(root) ?? [], name]);
  }
  return found;
}

const usage = `Usage: bitter-pi browser [--dir PATH] or /browser [--dir PATH]

Install or update Bitter Browser on this computer.
Works with Chrome, Chromium, Brave and Edge.
Then load the extension and turn on Browser access in your browser.

--dir PATH  Set up only this browser data directory, even over SSH.`;

/**
 * Install or update Bitter Browser. Returns text for the user.
 * @param {string[]} args
 */
export async function run(args) {
  if (args.length === 1 && args[0] === '--help') return usage;
  if (args.length && (args.length !== 2 || args[0] !== '--dir' || !args[1])) throw Error(usage);
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw Error('Bitter Browser supports macOS and Linux.');
  const custom = args[1] && resolve(args[1].replace(/^~(?=\/|$)/, homedir()));
  if (custom && !statSync(custom, { throwIfNoEntry: false })?.isDirectory()) throw Error('Browser data directory not found: ' + custom);
  const { SSH_CONNECTION, SSH_CLIENT, SSH_TTY } = process.env;
  const remote = `1. On the computer where you browse, run /browser in Pi or use a terminal:

   npx --allow-git=root github:zenworr/bitter-pi browser

2. If Pi runs on another machine, also run this on the desktop:

   npx --allow-git=root github:zenworr/bitter-pi connect HOST browser

   Replace HOST with the SSH destination for the account running Pi.
   Leave the connect command running.`;
  if (!custom && (SSH_CONNECTION || SSH_CLIENT || SSH_TTY)) return 'Nothing was set up on this machine.\n\n' + remote;
  const roots = custom ? new Map([[custom, [custom]]]) : discover();
  if (!roots.size) {
    throw Error('No browser profile found.\n\nOpen Chrome, Chromium, Brave or Edge once and run setup again.\n' +
      'For a custom browser data directory, add --dir PATH.\n\nIf you browse on another computer:\n\n' + remote);
  }

  const install = join(homedir(), '.local/share/bitter-browser');
  const helper = join(install, 'bitter-browser'), extension = join(install, 'extension');
  const ready = [], notes = [];
  for (const [root, names] of roots) {
    const target = join(root, 'NativeMessagingHosts/org.bitter_browser.host.json');
    let current;
    try { current = json(target).path; } catch { /* Missing or unreadable. The helper decides. */ }
    // An extension loaded from another copy works only while its registration stays.
    if (typeof current === 'string' && existsSync(current) && !(existsSync(helper) && realpathSync(current) === realpathSync(helper))) {
      notes.push(`${names.join(' and ')}: setup kept the existing registration at ${target}. Update the copy at ${current}.`);
    } else ready.push([root, names]);
  }
  if (!ready.length) throw Error(notes.join('\n'));

  await exec(python, ['-c', 'import sys; sys.exit(sys.version_info < (3, 9))']).catch(() => {
    throw Error(`Bitter Browser needs Python 3.9 or later at ${python}. ` + (process.platform === 'darwin'
      ? 'Install Apple’s Command Line Tools with xcode-select --install, then run setup again.'
      : 'Install Python 3 with your package manager, then run setup again.'));
  });
  const manifest = join(extension, 'manifest.json');
  if (lstatSync(install, { throwIfNoEntry: false })?.isSymbolicLink() ||
      ((existsSync(helper) || existsSync(extension)) && (!existsSync(manifest) || json(manifest).name !== 'Bitter Browser'))) {
    throw Error('Setup stopped to avoid replacing unrecognized files at ' + install);
  }
  for (const file of ['extension', 'bitter-browser']) {
    cpSync(join(source, file), join(install, file), {
      recursive: true,
      filter(src, dest) {
        const existing = lstatSync(dest, { throwIfNoEntry: false });
        if (existing?.isSymbolicLink()) throw Error('Setup stopped to avoid replacing a symbolic link: ' + dest);
        // Don't inherit read-only package directory modes. Repair earlier copies too.
        if (statSync(src).isDirectory()) {
          if (!existing) mkdirSync(dest, { recursive: true });
          else if (existing.isDirectory() && !(existing.mode & 0o200)) chmodSync(dest, existing.mode | 0o200);
        }
        return true;
      },
    });
  }
  chmodSync(helper, 0o755);

  const registered = [];
  for (const [root, names] of ready) {
    try {
      // Brave on macOS reads Chrome’s directory even without Chrome.
      if (!custom) mkdirSync(root, { recursive: true });
      await exec(python, [helper, 'register', root]);
      registered.push(...names);
    } catch (e) {
      const { stderr, message } = /** @type {Error & { stderr?: string }} */ (e);
      notes.push(`${names.join(' and ')}: ${stderr?.trim() || message}`);
    }
  }
  if (!registered.length) throw Error([
    ...notes,
    `Setup copied the files to ${install} but couldn’t register the helper program.`,
    `Fix the registration error above and run this command again. If you already loaded the extension from ${extension}, click Reload on Bitter Browser on your browser’s extensions page.`,
  ].join('\n'));
  return [
    'Registered the Bitter Browser helper for ' + registered.join(', ') + '.',
    ...notes,
    '',
    'Finish in your browser:',
    '',
    '1. Open chrome://extensions, brave://extensions or edge://extensions.',
    '   Turn on Developer mode.',
    '',
    '2. Click Load unpacked and choose this folder:',
    '   ' + extension,
    ...(process.platform === 'darwin' ? ['   Press Shift+Command+G to enter the path.'] : []),
    '   Already loaded it? Click Reload on Bitter Browser instead.',
    '',
    '3. Open Bitter Browser from the extensions menu.',
    '   If access is off, choose a duration and turn on Browser access.',
  ].join('\n');
}
