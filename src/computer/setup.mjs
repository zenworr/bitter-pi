const usage = 'Usage: bitter-pi computer [uninstall] or /computer [uninstall]\n' +
  'Open Bitter Computer on this desktop. Setup installs or updates the app if needed.\n' +
  'Use Desktop access in the app to start or stop sharing.\n' +
  'While sharing is on, any program that can use the connection can see and control\n' +
  'your desktop, subject to your system permissions.\n' +
  'uninstall  Remove the app and clear saved desktop access for this account.';

/** @param {string[]} args @param {(message: string) => void} [progress] */
export async function run(args, progress) {
  if (args.length === 1 && args[0] === '--help') return usage;
  if (args.length && (args.length !== 1 || args[0] !== 'uninstall')) throw Error(usage);
  const action = args.length ? 'uninstall' : 'open';

  const { SSH_CONNECTION, SSH_CLIENT, SSH_TTY, WAYLAND_DISPLAY } = process.env;
  if (action === 'open' && (SSH_CONNECTION || SSH_CLIENT || SSH_TTY || (process.platform === 'linux' && !WAYLAND_DISPLAY))) {
    return 'Bitter Computer needs Linux with Wayland or macOS 14 or later.\n' +
      'On the desktop you want to control, run /computer in Pi or use a terminal:\n' +
      'npx --allow-git=root github:zenworr/bitter-pi computer\n' +
      'If Pi runs on another machine, also run this on the desktop:\n' +
      'npx --allow-git=root github:zenworr/bitter-pi connect HOST computer\n' +
      'Replace HOST with the SSH destination for the account running Pi. Leave the connect command running.';
  }
  if (process.platform === 'linux') return (await import('./setup-linux.mjs')).linuxSetup(action);
  if (process.platform === 'darwin') return (await import('./setup-macos.mjs')).macSetup(action, undefined, progress);
  throw Error('Bitter Computer requires a Wayland desktop or macOS 14 or later.');
}
