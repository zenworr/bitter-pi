const usage = 'Usage: bitter-pi computer [uninstall] or /computer [uninstall]\n' +
  'Open the desktop access switch or remove the local helper.';

/** @param {string[]} args @param {(message: string) => void} [progress] */
export async function run(args, progress) {
  if (args.length === 1 && args[0] === '--help') return usage;
  if (args.length && (args.length !== 1 || args[0] !== 'uninstall')) throw Error(usage);
  const action = args.length ? 'uninstall' : 'open';

  const { SSH_CONNECTION, SSH_CLIENT, SSH_TTY, WAYLAND_DISPLAY } = process.env;
  if (action === 'open' && (SSH_CONNECTION || SSH_CLIENT || SSH_TTY || (process.platform === 'linux' && !WAYLAND_DISPLAY))) {
    return 'On the desktop (Wayland or macOS), run /computer in Pi or npx --allow-git=root github:zenworr/bitter-pi computer in a terminal.\n' +
      'For remote Pi, also run npx --allow-git=root github:zenworr/bitter-pi connect HOST computer there and keep it running. HOST is the SSH destination for the Pi machine.';
  }
  if (process.platform === 'linux') return (await import('./setup-linux.mjs')).linuxSetup(action);
  if (process.platform === 'darwin') return (await import('./setup-macos.mjs')).macSetup(action, undefined, progress);
  throw Error('Bitter Computer requires a Wayland desktop or macOS 14 or later.');
}
