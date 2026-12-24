import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const packaged = join(root, 'computer/kde/AppDir');

/** Every package it needs, by os-release ID. Package managers skip what is already there. */
const commands = {
  debian: ['apt install', 'python3-gi gir1.2-gtk-4.0 gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-base gstreamer1.0-pipewire'],
  fedora: ['dnf install', 'python3-gobject gtk4 gstreamer1-plugins-base pipewire-gstreamer'],
  arch: ['pacman -S --needed', 'python-gobject gtk4 gst-plugins-base gst-plugin-pipewire'],
  suse: ['zypper install', 'python3-gobject python3-gobject-Gdk typelib-1_0-Gtk-4_0 typelib-1_0-GstVideo-1_0 gstreamer-plugins-base gstreamer-plugin-pipewire'],
};

/** Files in the installed copy and where the package has them. npm leaves out the AppDir's links. */
function sources() {
  const files = globSync(['AppRun', '*.py', '*.desktop'], { cwd: packaged }).map(name => [name, join(packaged, name)]);
  for (const [folder, from] of [['icons', 'src/browser/extension/icons'], ['atspi', 'src/computer/reference/atspi']]) {
    for (const name of readdirSync(join(root, from))) files.push([join(folder, name), join(root, from, name)]);
  }
  return [...files, ['COPYING.at-spi2-core', join(root, 'licenses/at-spi2-core.txt')]].sort(([a], [b]) => a < b ? -1 : 1);
}

function sourceDigest() {
  const hash = createHash('sha256');
  for (const [name, from] of sources()) hash.update(`${name}\0`).update(createHash('sha256').update(readFileSync(from)).digest());
  return hash.digest('hex');
}

/** @param {string} app @param {string} digest */
function install(app, digest) {
  mkdirSync(dirname(app), { recursive: true });
  const next = mkdtempSync(`${app}-`);
  try {
    for (const [name, from] of sources()) {
      mkdirSync(dirname(join(next, name)), { recursive: true });
      copyFileSync(from, join(next, name));
    }
    chmodSync(join(next, 'AppRun'), 0o755);
    writeFileSync(join(next, 'source'), digest);
    rmSync(app, { recursive: true, force: true });
    renameSync(next, app);
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
}

/** The helper locks this file while it runs, wherever it was started from. @param {string} lock */
async function running(lock) {
  if (!existsSync(lock)) return false;
  try {
    await run('flock', ['-n', '-E', '42', lock, 'true']);
    return false;
  } catch (e) {
    if (/** @type {{ code?: unknown }} */ (e).code === 42) return true;
    throw e;
  }
}

/** Packages the helper needs, with the command that installs them, or ''. */
async function problems() {
  /** @type {{ missing: string[], outdated: string[] }} */
  let found;
  try {
    const { stdout } = await run('/usr/bin/python3', ['-I', join(packaged, 'check.py')]);
    found = JSON.parse(stdout);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
    found = { missing: ['/usr/bin/python3'], outdated: [] };
  }
  const { missing, outdated } = found;
  const lines = [];
  if (missing.length) {
    const release = Object.fromEntries(readFileSync('/etc/os-release', 'utf8').split('\n')
      .map(line => line.split('=')).map(([key, value = '']) => [key, value.replace(/["']/g, '')]));
    const id = [release.ID, ...(release.ID_LIKE ?? '').split(' ')].find(id => id in commands);
    lines.push(`Missing: ${missing.join(', ')}.`);
    if (id) {
      const [command, packages] = commands[/** @type {keyof typeof commands} */ (id)];
      // Image-based systems such as Silverblue and Bazzite have dnf but can't install with it.
      const image = existsSync('/run/ostree-booted');
      lines.push(`Install with: sudo ${image ? 'rpm-ostree install' : command} ${packages}${image ? '\nThen restart the computer.' : ''}`);
    } else {
      lines.push('Install PyGObject, GTK 4, the GStreamer base plugins and PipeWire’s GStreamer plugin, with their introspection data.');
    }
  }
  if (outdated.length) lines.push(`Needs ${outdated.join(' and ')}. This usually takes a newer release of your distribution.`);
  return lines.join('\n');
}

/**
 * Install, update and open the helper, or remove it. Nothing here grants access or stops a running helper.
 * @param {'open' | 'uninstall'} action
 * @returns {Promise<string>}
 */
export async function linuxSetup(action) {
  const { XDG_RUNTIME_DIR, XDG_DATA_HOME, XDG_STATE_HOME } = process.env;
  const runtime = join(XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, 'bitter-computer');
  const data = XDG_DATA_HOME || join(homedir(), '.local/share');
  const state = join(XDG_STATE_HOME || join(homedir(), '.local/state'), 'bitter-computer');
  const app = join(data, 'bitter-computer/AppDir');
  const installed = existsSync(app);
  // Only copies made here have this file. It identifies their sources.
  const stamp = join(app, 'source');
  if (installed && !existsSync(stamp)) throw Error(`${app} wasn’t installed by Bitter Pi. Move it away first.`);
  const digest = sourceDigest();
  const current = installed && readFileSync(stamp, 'utf8') === digest;
  const busy = await running(join(runtime, 'lock'));

  if (action === 'uninstall') {
    if (!installed) return 'Bitter Computer isn’t installed.';
    if (busy || existsSync(join(state, 'grant'))) throw Error('Bitter Computer is running or has a saved access grant. Open it, turn Desktop access off and quit, then uninstall again.');
    const id = 'io.github.zenworr.BitterComputer';
    const entry = join(data, `applications/${id}.desktop`);
    // Another copy, such as an AppImage, may have registered itself since.
    if (existsSync(entry) && readFileSync(entry, 'utf8').includes(`Exec="${app}/AppRun"`)) {
      rmSync(join(data, `icons/hicolor/128x128/apps/${id}.png`), { force: true });
      rmSync(entry);
    }
    // Last, so that a failed uninstall can be repeated.
    rmSync(app, { recursive: true });
    for (const folder of [state, dirname(app)]) if (existsSync(folder) && !readdirSync(folder).length) rmdirSync(folder);
    return 'Bitter Computer is uninstalled. Packages from your distribution stay installed.';
  }

  if (!busy) {
    const found = await problems();
    if (found) throw Error(`Bitter Computer can’t open here.\n${found}`);
    if (!current) install(app, digest);
  }
  const env = { ...process.env };
  delete env.APPIMAGE; // Set by a terminal that is itself an AppImage. The helper would register that path as its own.
  const temp = mkdtempSync(join(tmpdir(), 'bitter-computer-'));
  try {
    const errors = openSync(join(temp, 'errors'), 'wx');
    // If the helper already runs, this one asks it to show its window and exits.
    const child = spawn(join(busy ? packaged : app, 'AppRun'), { cwd: '/', detached: true, env, stdio: ['ignore', 'pipe', errors] });
    closeSync(errors);
    const outcome = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code ?? signal));
      child.stdout?.on('data', () => resolve(0));
    });
    child.stdout?.destroy();
    child.unref();
    if (outcome !== 0) throw Error(`Bitter Computer stopped while opening (${outcome}).\n${readFileSync(join(temp, 'errors'), 'utf8').trim().slice(-4000)}`);
  } finally {
    rmSync(temp, { recursive: true });
  }
  if (!current && busy) return 'Bitter Computer is open, but an update is waiting. Turn Desktop access off and quit the app, then open Computer again to update.';
  return `Bitter Computer is ${current ? '' : installed ? 'updated and ' : 'installed and '}open. Choose a duration and turn on Desktop access.`;
}
