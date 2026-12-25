const usage = `Usage: bitter-pi computer [uninstall] or /computer [uninstall]

Open Bitter Computer on this desktop.
Setup installs or updates the app if needed.
Use Desktop access in the app to start or stop sharing.
Quit disconnects everyone. Reopening the app can resume saved access.

While sharing is on, any program that can use the connection can see and
control your desktop, subject to your system permissions.

uninstall  Remove the app and clear saved desktop access for this account.`;

/** @param {string[]} args @param {(message: string) => void} [progress] @param {AbortSignal} [signal] Stops the progress timer, not setup. */
export async function run(args, progress, signal) {
  if (args.length === 1 && args[0] === '--help') return usage;
  if (args.length && (args.length !== 1 || args[0] !== 'uninstall')) throw Error(usage);
  const action = args.length ? 'uninstall' : 'open';

  const { SSH_CONNECTION, SSH_CLIENT, SSH_TTY, WAYLAND_DISPLAY } = process.env;
  if (action === 'open' && (SSH_CONNECTION || SSH_CLIENT || SSH_TTY || (process.platform === 'linux' && !WAYLAND_DISPLAY))) {
    return `Nothing was set up on this machine.
Use a Mac with macOS 14 or later, or a Linux desktop running KDE Plasma
or GNOME on Wayland with system Python 3.13 or later.

1. On the desktop you want to control, run /computer in Pi.
   Or use a terminal there (Node.js 24 or later and Git):

   npx --allow-git=root github:zenworr/bitter-pi computer

2. If Pi runs elsewhere, connect from the desktop.
   Replace HOST with the SSH destination for the account running Pi.
   If Desktop access is on, that account can use your desktop immediately.

   npx --allow-git=root github:zenworr/bitter-pi connect HOST computer

   Leave this command running. Press Ctrl+C to disconnect.`;
  }
  if (process.platform === 'linux') return (await import('./setup-linux.mjs')).linuxSetup(action);
  if (process.platform === 'darwin') return (await import('./setup-macos.mjs')).macSetup(action, undefined, progress, signal);
  throw Error('Bitter Computer requires a Wayland desktop or macOS 14 or later.');
}
