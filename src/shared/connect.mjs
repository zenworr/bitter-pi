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
fallback=
for tool in $tools; do
  target=$runtime/bitter-$tool
  if [ ! -e "$target/lock" ] && mkdir -p "$target" && ln -s "$dir/$tool/control.sock" "$target/"; then
    echo "SSH now forwards $tool connections from Pi’s default path on the remote host: $target/control.sock"
  else
    echo "Couldn’t forward $tool connections from this path on the remote host: $target/control.sock"
    fallback=yes
  fi
done
if [ -n "$fallback" ]; then
  echo "Pi may still reach another desktop."
  echo "To use this connection, start Pi on the remote host with:"
  # Pin every requested tool, even if Pi inherits overrides for another desktop.
  for tool in $tools; do
    printf ' BITTER_%s_SOCKET=%s/control.sock' "$(echo $tool | tr a-z A-Z)" "$dir/$tool"
  done
  echo " pi"
fi
echo "While access is on at the desktop, any program in the remote account can use the shared tools."
echo "Leave this command running. Press Ctrl+C to disconnect without turning off local access."
`;

const usage = `Usage: bitter-pi connect HOST [computer|browser]

Run this on the desktop. Replace HOST with the SSH destination for the account
running Pi. Add computer or browser to share just one tool. Otherwise, Pi can
use both Bitter Computer and Bitter Browser while this command runs.

On the desktop, turn on Desktop access in Bitter Computer or Browser access
in the Bitter Browser extension to allow sharing. While access is on, any
program in the remote account can use that tool.
Press Ctrl+C to disconnect without turning off local access.`;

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
  } finally {
    for (const signal of signals) process.off(signal, stop);
    cleanup();
  }
}
