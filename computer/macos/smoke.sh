#!/bin/sh
# Check that the app opens with access off and quits cleanly.
set -eu
fail() { echo "$*" >&2; exit 1; }
# Launch Services uses the logged-in account, not the installer's temporary HOME.
HOME=$(/usr/bin/python3 -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')
runtime="$HOME/Library/Caches/bitter-computer"
state="$HOME/Library/Application Support/bitter-computer/grant"
if pgrep -x BitterComputer >/dev/null || [ -e "$state" ]; then
  fail 'Bitter Computer is running or has a saved access file on this account. Use a separate test account.'
fi
app=$1
app_pid() { lsof -nP -a -d txt -t "$app/Contents/MacOS/BitterComputer"; }
pid=
ours() { [ -n "$pid" ] && [ "$(app_pid)" = "$pid" ]; }
trap 'if ours; then kill -TERM "$pid" || true; fi' EXIT
open "$app"
# The lock file can outlive the app. Wait for this copy to open it.
ready=false
for _ in $(seq 100); do
  pid=$(app_pid || true)
  case $pid in *[!0-9]*) pid=; fail 'Multiple processes for the app.' ;; esac
  if [ -n "$pid" ] && [ -e "$runtime/lock" ] && lsof -nP -a -p "$pid" -t "$runtime/lock" >/dev/null; then
    ready=true
    break
  fi
  sleep 0.1
done
"$ready" || fail "Bitter Computer did not open its runtime lock (PID: ${pid:-not found})."
sleep 2
[ "$(lsof -nP -t "$runtime/lock")" = "$pid" ] || fail 'Expected only the app to have the lock open.'
# An open descriptor alone doesn't prove the app acquired its exclusive flock.
/usr/bin/python3 - "$runtime/lock" <<'PY'
import fcntl, sys
with open(sys.argv[1]) as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        sys.exit("Bitter Computer's runtime lock is not held exclusively.")
PY
[ "$(ps -o ppid= -p "$pid" | tr -d ' ')" = 1 ] || fail 'Expected a launchd child.'
[ "$(stat -f %Lp "$runtime")" = 700 ] || fail 'Expected a private runtime directory.'
[ ! -e "$runtime/control.sock" ] || fail 'Unexpected control socket with access off.'
[ ! -e "$state" ] || fail 'Unexpected saved access file.'
ps -o rss=,time= -p "$pid"
ours || fail 'The Bitter Computer process exited before shutdown.'
kill -TERM "$pid"
for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || exit 0; sleep 0.1; done
fail 'Bitter Computer did not quit.'
