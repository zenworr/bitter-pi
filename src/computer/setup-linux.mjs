import { execFile, spawn } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { digest, installedSource, replace, root } from './install.mjs';

const run = promisify(execFile);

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
  files.push(['bitter-pi.svg', join(root, 'src/browser/extension/bitter-pi.svg')]);
  for (const [folder, from] of [['icons', 'src/browser/extension/icons'], ['atspi', 'src/computer/reference/atspi']]) {
    for (const name of readdirSync(join(root, from))) files.push([join(folder, name), join(root, from, name)]);
  }
  return [...files, ['COPYING.at-spi2-core', join(root, 'licenses/at-spi2-core.txt')]].sort(([a], [b]) => a < b ? -1 : 1);
}

/** @param {string} app @param {string} installed @param {string[][]} files @param {string} source @param {string} lock */
async function install(app, installed, files, source, lock) {
  mkdirSync(dirname(app), { recursive: true });
  const stage = mkdtempSync(`${app}-`);
  const next = join(stage, 'AppDir');
  try {
    for (const [name, from] of files) {
      mkdirSync(dirname(join(next, name)), { recursive: true });
      copyFileSync(from, join(next, name));
    }
    chmodSync(join(next, 'AppRun'), 0o755);
    writeFileSync(join(next, 'bitter-pi-source'), source);
    writeFileSync(join(next, 'VERSION'), JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
    if (await running(lock)) return false;
    replace(app, stage, installed);
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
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
      lines.push(`Install with:\n\nsudo ${image ? 'rpm-ostree install' : command} ${packages}${image ? '\n\nThen restart the computer.' : ''}`);
    } else {
      lines.push('Install PyGObject, GTK 4, the GStreamer base plugins and PipeWire’s GStreamer plugin, with their introspection data.');
    }
  }
  if (outdated.length) lines.push(`Needs ${outdated.join(' and ')}. You may need to upgrade your Linux distribution.`);
  return lines.join('\n\n');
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
  const lock = join(runtime, 'lock');
  let busy = await running(lock);
  const installed = installedSource(app);

  if (action === 'uninstall') {
    if (!installed) return 'Bitter Pi couldn’t find its copy of Bitter Computer. Saved access hasn’t changed.';
    if (busy) throw Error('Choose Quit in Bitter Computer, then run the uninstall command again.');
    rmSync(join(state, 'grant'), { force: true });
    const id = 'io.github.zenworr.BitterComputer';
    const entry = join(data, `applications/${id}.desktop`);
    // Another copy, such as an AppImage, may have registered itself since.
    // Match app.py’s Exec quoting and desktop-file escaping, including resolved home links.
    const path = realpathSync(app).replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%');
    if (existsSync(entry) && readFileSync(entry, 'utf8').split('\n').includes(`Exec="${path}/AppRun"`)) {
      rmSync(join(data, `icons/hicolor/128x128/apps/${id}.png`), { force: true });
      rmSync(entry);
    }
    // Last, so that a failed uninstall can be repeated.
    rmSync(app, { recursive: true });
    return 'Removed Bitter Computer and cleared saved desktop access for this account. System packages are still installed.';
  }

  const files = sources();
  const source = digest(files);
  const current = installed === source;
  const preflight = !current && !busy;
  if (preflight) {
    const found = await problems();
    if (found) throw Error(`Bitter Computer can’t start yet. Fix the issues below, then run this command again.\n\n${found}`);
    busy = !await install(app, installed, files, source, lock);
  }
  const env = { ...process.env };
  delete env.APPIMAGE; // Set by a terminal that is itself an AppImage. The helper would register that path as its own.
  const temp = mkdtempSync(join(tmpdir(), 'bitter-computer-'));
  try {
    const errors = openSync(join(temp, 'errors'), 'wx');
    // If the helper already runs, this one asks it to show its window and exits.
    const child = spawn(join(busy && !installed ? packaged : app, 'AppRun'), { cwd: '/', detached: true, env, stdio: ['ignore', 'pipe', errors] });
    closeSync(errors);
    const outcome = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code ?? signal));
      child.stdout?.on('data', () => resolve(0));
    });
    child.stdout?.destroy();
    child.unref();
    if (outcome !== 0) throw Error(`Bitter Computer stopped while opening (${outcome}).\n${readFileSync(join(temp, 'errors'), 'utf8').trim().slice(-4000)}`);
  } catch (error) {
    // Dependencies may have changed since installation. Diagnose without launching twice.
    if (!preflight && error instanceof Error) {
      const found = await problems().catch(() => '');
      if (found) error.message += '\n\n' + found;
    }
    throw error;
  } finally {
    rmSync(temp, { recursive: true });
  }
  const request = 'Asked Bitter Computer to show its window.';
  if (!current && busy) return `${request}\nTo ${installed ? 'update it' : 'install the copy bundled with Bitter Pi'}, choose Quit in the app and run this command again.`;
  if (current || installed) return `${current ? '' : 'Updated. '}${request}\nCheck Desktop access in the app to see whether sharing is on.`;
  return `Installed. ${request}

1. To share your desktop, choose a duration in Bitter Computer
   and turn on Desktop access.

2. KDE or GNOME may then ask which screens to share.
   They may also ask whether to allow mouse and keyboard control.

Only shared screens appear in screenshots.
Agents may still control apps on other screens.`;
}
