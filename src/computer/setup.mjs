const usage = 'Usage: bitter-pi computer [open|status|uninstall] or /computer [open|status|uninstall]\n' +
  'Open the desktop access switch (default), check local setup or remove the local helper.';

/** @param {string[]} args */
export async function run(args) {
  const [action = 'open'] = args;
  if (args.length === 1 && (action === '--help' || action === 'help')) return usage;
  if (args.length > 1 || (action !== 'open' && action !== 'status' && action !== 'uninstall')) throw Error(usage);

  const { SSH_CONNECTION, SSH_CLIENT, SSH_TTY, WAYLAND_DISPLAY } = process.env;
  if (action === 'open' && (SSH_CONNECTION || SSH_CLIENT || SSH_TTY || (process.platform === 'linux' && !WAYLAND_DISPLAY))) {
    return 'Open /computer or run bitter-pi computer on the desktop (Wayland or macOS), not in SSH.\n' +
      'For remote Pi, also run bitter-pi connect HOST computer there and keep it running. HOST is the SSH destination for the Pi machine.';
  }
  if (process.platform === 'linux') return (await import('./setup-linux.mjs')).linuxSetup(action);
  if (process.platform === 'darwin') return (await import('./setup-macos.mjs')).macSetup(action);
  throw Error('Bitter Computer requires a Wayland desktop or macOS 14 or later.');
}
