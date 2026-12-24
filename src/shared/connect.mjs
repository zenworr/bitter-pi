import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

// Runs on the remote host and prints a private directory for the forwarded sockets. Once they
// exist, Pi's default paths become symlinks to them. Creating a symlink is atomic, never
// overwrites and shows who owns the path.
const prepare = `
tools=$*
umask 077
case $(uname) in
  Darwin) runtime=$HOME/Library/Caches ;;
  *) runtime=\${XDG_RUNTIME_DIR:-/run/user/$(id -u)} ;;
esac
cleanup() {
  [ -n "$dir" ] || return
  for tool in $tools; do
    link=$runtime/bitter-$tool/control.sock
    [ "$(readlink "$link")" != "$dir/$tool/control.sock" ] || rm -f "$link"
  done
  rm -rf "$dir"
}
dir=
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap '' PIPE # Losing SSH during output must not bypass cleanup.
dir=$(mktemp -d /tmp/bitter-pi.XXXXXX) || exit 1
for tool in $tools; do mkdir "$dir/$tool"; done
printf '\\n%s\\n' "$dir"
exec >&2
`;

const publish = `
echo "SSH forwarding from the remote Pi host to this desktop"
fallback=
for tool in $tools; do
  target=$runtime/bitter-$tool
  if [ ! -e "$target/lock" ] && mkdir -p "$target" && ln -s "$dir/$tool/control.sock" "$target/"; then
    echo "  $tool: using Pi’s default path on the remote host"
    echo "    $target/control.sock"
  else
    echo "  $tool: couldn’t use Pi’s default path"
    echo "    $target/control.sock"
    echo "    Another connection or helper may already be using it."
    fallback=yes
  fi
done
if [ -n "$fallback" ]; then
  echo
  echo "Pi may still reach another desktop."
  echo "To use this connection, start Pi on the remote host with:"
  # Pin every requested tool, even if Pi inherits overrides for another desktop.
  for tool in $tools; do
    printf ' BITTER_%s_SOCKET=%s/control.sock' "$(echo $tool | tr a-z A-Z)" "$dir/$tool"
  done
  echo " pi"
fi
echo
echo "Control sharing on this desktop:"
for tool in $tools; do
  case $tool in
    computer) echo "  Desktop access in Bitter Computer" ;;
    browser) echo "  Browser access in the Bitter Browser extension" ;;
  esac
done
echo "If access is already on, sharing starts immediately."
echo "While access is on, any program in the remote account can use that tool."
echo
echo "Leave this command running. Press Ctrl+C to disconnect."
echo "Disconnecting leaves local access unchanged."
`;

const usage = `Usage: bitter-pi connect HOST [computer|browser]

Run this on the desktop. HOST is the SSH destination for the account
running Pi. By default, SSH forwards both tools. To forward just one:

  computer   Forward only Bitter Computer (Desktop access)
  browser    Forward only Bitter Browser (Browser access)

Check the access switches on this desktop before connecting.
If access is already on, sharing starts immediately.
While access is on, any program in the remote account can use that tool.

Leave this command running. Press Ctrl+C to disconnect.
Disconnecting leaves local access unchanged.`;

/** @param {string[]} args */
export async function run(args) {
  const [host, only] = args;
  if (host === '--help' || host === '-h') return usage;
  if (!host || host.startsWith('-') || args.length > 2 || ![undefined, 'computer', 'browser'].includes(only)) {
    throw Error(usage);
  }
  const tools = only ? [only] : ['computer', 'browser'];
  const runtime = process.platform === 'darwin'
    ? `${homedir()}/Library/Caches`
    : process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  if (runtime.includes('${')) throw Error('Can’t connect because OpenSSH would change the desktop socket path. Check for variable references in: ' + runtime);
  // ssh -R splits at colons, unescapes backslashes and expands percent tokens.
  const local = runtime.replace(/[\\:]/g, '\\$&').replaceAll('%', '%%');

  // macOS TMPDIR paths can exceed the socket path limit.
  let temp = mkdtempSync('/tmp/bitter-pi-');
  const cleanup = () => {
    if (temp) rmSync(temp, { recursive: true, force: true });
    temp = '';
  };
  const control = `${temp}/ssh`;
  // Own the SSH connection: one shared with other sessions would keep the forwards.
  const ssh = spawn('ssh', [
    '-T', '-M', '-S', control, '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no',
    '-o', 'StdinNull=no', '-o', 'SessionType=default', '-o', 'ClearAllForwardings=yes', '-o', 'RemoteCommand=none',
    '--', host, 'exec', 'sh', '-s', '--', ...tools,
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  let stopped = false;
  const stop = () => {
    stopped = true;
    ssh.kill();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  try {
    ssh.stdin.on('error', () => {}); // The exit status reports an early SSH failure.
    // Leave stdin open. The remote script cleans up at EOF, even if this process is killed.
    ssh.stdin.write(prepare);
    createInterface({ input: ssh.stdout }).on('line', dir => {
      if (!/^\/tmp\/bitter-pi\.\w+$/.test(dir)) return; // Shell startup files can print too.
      const forwards = tools.flatMap(tool => ['-R', `${dir}/${tool}/control.sock:${local}/bitter-${tool}/control.sock`]);
      // An empty config keeps the user's own forwards out of this request.
      spawn('ssh', ['-F', '/dev/null', '-S', control, '-O', 'forward', ...forwards, '--', host], { stdio: ['ignore', 'inherit', 'inherit'] })
        .on('error', error => console.error(error.message))
        .on('close', code => {
          cleanup();
          if (code === 0) ssh.stdin.write(publish);
          else ssh.stdin.end('exit 1\n');
        });
    });
    const [code, signal] = await once(ssh, 'close');
    if (stopped) return 'Disconnected.';
    throw Error(`SSH connection to ${host} ended (${signal ?? `exit ${code}`}). Run the connect command again on the desktop to reconnect.`);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') {
      throw Error('Can’t find ssh. Install the OpenSSH client (8.7 or later) on this desktop, then run connect again.');
    }
    throw e;
  } finally {
    for (const signal of signals) process.off(signal, stop);
    cleanup();
  }
}
