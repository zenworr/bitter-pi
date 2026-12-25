import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const linux = process.platform === 'linux' ? test : test.skip;

// Stands in for the helper: one instance by lock, "open" on stdout, and a later launch exits after reporting in.
const helper = `#!/usr/bin/python3 -I
import fcntl, os, sys, time
from pathlib import Path
here, runtime = Path(__file__).parent, Path(os.environ['XDG_RUNTIME_DIR']) / 'bitter-computer'
if (here / 'broken.py').exists():
    sys.exit('No module named broken')
runtime.mkdir(mode=0o700, exist_ok=True)
lock = (runtime / 'lock').open('a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    (runtime / 'shown').touch()
    sys.exit()
(runtime / 'env').write_text(f"{os.getpid()} {here} {os.environ.get('APPIMAGE')} {os.getsid(0) == os.getpid()}")
print('open', flush=True)
while not (runtime / 'quit').exists():
    time.sleep(.01)
`;

/** An npm package without links, holding the real setup and a scripted helper. */
async function fixture(t, check = { missing: [], outdated: [] }) {
  const base = mkdtempSync(join(tmpdir(), 'setup-linux-'));
  const pack = join(base, 'pack'), runtime = join(base, 'run/bitter-computer');
  const appdir = join(pack, 'computer/kde/AppDir');
  mkdirSync(appdir, { recursive: true });
  mkdirSync(join(base, 'run'));
  for (const path of ['src/computer/setup-linux.mjs', 'src/computer/install.mjs', 'src/computer/reference/atspi', 'src/browser/extension/icons', 'src/browser/extension/bitter-pi.svg', 'licenses/at-spi2-core.txt']) {
    cpSync(join(repo, path), join(pack, path), { recursive: true });
  }
  writeFileSync(join(pack, 'package.json'), '{"version":"2.3.4"}');
  writeFileSync(join(appdir, 'AppRun'), helper, { mode: 0o755 });
  writeFileSync(join(appdir, 'check.py'), `print(${JSON.stringify(JSON.stringify(check))})`);
  // execFile inherits the native environment, not a replacement process.env object.
  for (const [key, value] of Object.entries({ XDG_RUNTIME_DIR: join(base, 'run'),
    XDG_DATA_HOME: join(base, 'data'), XDG_STATE_HOME: join(base, 'state'), APPIMAGE: '/opt/terminal.AppImage' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const lock = join(runtime, 'lock');
  async function quit() {
    if (!existsSync(lock)) return;
    writeFileSync(join(runtime, 'quit'), '');
    execFileSync('flock', ['-w', '10', lock, 'true']);
    rmSync(join(runtime, 'quit'));
  }
  t.after(async () => {
    await quit();
    rmSync(base, { recursive: true });
  });
  const { linuxSetup } = await import(join(pack, 'src/computer/setup-linux.mjs'));
  return { base, pack, appdir, runtime, quit, linuxSetup, app: join(base, 'data/bitter-computer/AppDir'),
    grant: join(base, 'state/bitter-computer/grant'), started: () => readFileSync(join(runtime, 'env'), 'utf8').split(' ') };
}

linux('installs a complete copy that outlives the package, and a second open asks the running one to show its window', async t => {
  const { base, pack, app, runtime, started, linuxSetup } = await fixture(t);
  assert.match(await linuxSetup('open'), /^Installed\. Asked Bitter Computer.*To share your desktop, choose a duration.*turn on Desktop access.*KDE or GNOME may then ask.*screens.*Only shared screens appear.*control apps on other screens/s);
  assert.equal(readFileSync(join(app, 'VERSION'), 'utf8').trim(), '2.3.4');
  const [pid, from, appimage, session] = started();
  assert.deepEqual([from, appimage, session], [app, 'None', 'True']);
  for (const name of ['bitter-pi.svg', 'icons/128.png', 'icons/off-16.png', 'atspi/Accessible.xml', 'COPYING.at-spi2-core']) assert(statSync(join(app, name)).size);
  assert.equal(await linuxSetup('open'), 'Asked Bitter Computer to show its window.\nCheck Desktop access in the app to see whether sharing is on.');
  assert(existsSync(join(runtime, 'shown')));
  assert.equal(started()[0], pid);
  // npx can delete the package at any time.
  renameSync(pack, join(base, 'gone'));
  process.kill(Number(pid), 0);
  assert(existsSync(join(app, 'AppRun')));
});

linux('reopening an unchanged install skips dependency checks', async t => {
  const { pack, appdir, app, quit, linuxSetup } = await fixture(t);
  writeFileSync(join(appdir, 'check.py'), `from pathlib import Path
if Path(${JSON.stringify(app)}).exists(): raise SystemExit('probe ran twice')
print('{"missing": [], "outdated": []}')`);
  await linuxSetup('open');
  await quit();
  writeFileSync(join(pack, 'package.json'), '{"version":"2.3.5"}');
  assert.match(await linuxSetup('open'), /^Asked Bitter Computer/);
  assert.equal(readFileSync(join(app, 'VERSION'), 'utf8').trim(), '2.3.4', 'No rebuild for unrelated package changes');
});

linux('a failed reopen diagnoses missing packages without masking the launch error', async t => {
  const { base, appdir, app, quit, linuxSetup } = await fixture(t);
  const probes = join(base, 'probes');
  writeFileSync(join(appdir, 'check.py'), `from pathlib import Path
with open(${JSON.stringify(probes)}, 'a') as f: f.write('x')
missing = Path(${JSON.stringify(join(app, 'broken.py'))}).exists()
print('{"missing":["GTK"],"outdated":[]}' if missing else '{"missing":[],"outdated":[]}')`);
  await linuxSetup('open');
  await quit();
  writeFileSync(join(app, 'broken.py'), '');
  await assert.rejects(linuxSetup('open'), /No module named broken\n\nMissing: GTK\.\n\nInstall /);
  assert.equal(readFileSync(probes, 'utf8'), 'xx');
  rmSync(join(app, 'broken.py'));
  writeFileSync(join(app, 'AppRun'), '#!/bin/sh\necho other failure >&2\nexit 1');
  await assert.rejects(linuxSetup('open'), /stopped while opening \(1\)\.\nother failure$/);
});

linux('an update waits for the running helper to quit', async t => {
  const { base, app, appdir, grant, quit, linuxSetup } = await fixture(t);
  writeFileSync(join(appdir, 'old.py'), '');
  await linuxSetup('open');
  mkdirSync(join(base, 'state/bitter-computer'), { recursive: true });
  const saved = '{"until":null,"token":"restore"}';
  writeFileSync(grant, saved);
  rmSync(join(appdir, 'old.py'));
  writeFileSync(join(appdir, 'broken.py'), '');
  const message = await linuxSetup('open');
  assert.match(message, /^Asked Bitter Computer to show its window\.\nTo update it, choose Quit/);
  assert.doesNotMatch(message, /turn .*off/i);
  rmSync(join(appdir, 'broken.py'));
  writeFileSync(join(appdir, 'new.py'), '');
  assert.match(await linuxSetup('open'), /To update it, choose Quit/);
  assert(existsSync(join(app, 'old.py')) && !existsSync(join(app, 'new.py')));
  await quit();
  const updated = await linuxSetup('open');
  assert.match(updated, /^Updated\. Asked Bitter Computer/);
  assert.doesNotMatch(updated, /turn on/i);
  assert.equal(readFileSync(grant, 'utf8'), saved);
  assert(!existsSync(join(app, 'old.py')) && existsSync(join(app, 'new.py')));
});

linux('a helper opened during dependency checks also keeps its installed files', async t => {
  const { app, appdir, runtime, quit, linuxSetup } = await fixture(t);
  await linuxSetup('open');
  await quit();
  writeFileSync(join(appdir, 'new.py'), '');
  writeFileSync(join(appdir, 'check.py'), `import os, subprocess
assert os.environ['XDG_RUNTIME_DIR'] == ${JSON.stringify(process.env.XDG_RUNTIME_DIR)}
child = subprocess.Popen([${JSON.stringify(join(app, 'AppRun'))}], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
assert child.stdout.readline().strip() == b'open'
print('{"missing": [], "outdated": []}')`);
  assert.match(await linuxSetup('open'), /To update it, choose Quit/);
  assert(existsSync(join(runtime, 'shown')));
  assert(!existsSync(join(app, 'new.py')));
});

linux('uninstall refuses while running, then clears the saved grant and only its own installation', async t => {
  const { base, app, appdir, grant, quit, linuxSetup } = await fixture(t);
  assert.match(await linuxSetup('uninstall'), /Bitter Pi couldn’t find its copy of Bitter Computer/);
  const directory = join(base, "real%$`\"\\");
  mkdirSync(directory);
  symlinkSync(directory, join(base, 'data'));
  await linuxSetup('open');
  mkdirSync(join(base, 'state/bitter-computer'), { recursive: true });
  writeFileSync(grant, '{"until":null,"token":"restore"}');
  await assert.rejects(linuxSetup('uninstall'), /Choose Quit in Bitter Computer/);
  assert(existsSync(grant) && existsSync(app));
  await quit();
  const entry = join(base, 'data/applications/io.github.zenworr.BitterComputer.desktop');
  const icon = join(base, 'data/icons/hicolor/128x128/apps/io.github.zenworr.BitterComputer.png');
  const register = path => {
    for (const file of [entry, icon]) mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(entry, `[Desktop Entry]\nExec="${path}"\n`);
    writeFileSync(icon, '');
  };
  register('/opt/BitterComputer.AppImage');
  assert.match(await linuxSetup('uninstall'), /Removed Bitter Computer and cleared saved desktop access/);
  assert(existsSync(entry) && existsSync(icon) && !existsSync(app) && !existsSync(grant));

  await linuxSetup('open');
  await quit();
  assert(!existsSync(grant));
  writeFileSync(grant, '{"until":1}');
  rmSync(join(appdir, 'check.py')); // No working dependency probe is required to uninstall.
  // app.py quotes Exec metacharacters, then doubles every backslash for the desktop file.
  register(join(realpathSync(base), "real%%\\\\$\\\\`\\\\\"\\\\\\\\", 'bitter-computer/AppDir/AppRun'));
  await linuxSetup('uninstall');
  assert(!existsSync(entry) && !existsSync(icon) && !existsSync(grant));
  assert.match(await linuxSetup('uninstall'), /Bitter Pi couldn’t find its copy of Bitter Computer/);
});

linux('a folder it didn’t install is left alone', async t => {
  const { app, linuxSetup } = await fixture(t);
  mkdirSync(app, { recursive: true });
  for (const action of ['open', 'uninstall']) await assert.rejects(linuxSetup(action), /move the existing copy to another location first/);
  assert(existsSync(app));
});

linux('missing packages stop it before anything is installed; a failed start shows why', async t => {
  const { app, appdir, linuxSetup } = await fixture(t, { missing: ['GStreamer element pipewiresrc'], outdated: ['GTK 4.14 or later (found 4.12)'] });
  await assert.rejects(linuxSetup('open'), ({ message }) => /Missing: GStreamer element pipewiresrc\.\n\nInstall /.test(message) && /Needs GTK 4\.14/.test(message));
  assert(!existsSync(app));
  writeFileSync(join(appdir, 'check.py'), 'print(\'{"missing": [], "outdated": []}\')');
  writeFileSync(join(appdir, 'broken.py'), '');
  await assert.rejects(linuxSetup('open'), /stopped while opening \(1\)\.\nNo module named broken/);
});

linux('the packaged check reports in every environment', { skip: !existsSync('/usr/bin/python3') }, () => {
  const { missing, outdated } = JSON.parse(execFileSync('/usr/bin/python3', ['-I', join(repo, 'computer/kde/AppDir/check.py')], { encoding: 'utf8' }));
  assert(Array.isArray(missing) && Array.isArray(outdated));
});
