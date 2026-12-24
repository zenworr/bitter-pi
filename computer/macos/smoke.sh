#!/bin/sh
# Check that the packaged app opens with access off and quits cleanly.
set -eu
runtime="$HOME/Library/Caches/bitter-computer"
state="$HOME/Library/Application Support/bitter-computer/grant"
if pgrep -x BitterComputer >/dev/null || [ -e "$state" ]; then
  echo 'Bitter Computer is running or has a saved access file on this account. Use a separate test account.' >&2
  exit 1
fi
dir=$(mktemp -d)
trap 'pkill -x BitterComputer || true; rm -rf "$dir"' EXIT
ditto -x -k "$1" "$dir"
open "$dir/Bitter Computer.app"
for _ in $(seq 100); do [ -e "$runtime/lock" ] && break; sleep 0.1; done
sleep 2
pid=$(pgrep -x BitterComputer)
[ "$(ps -o ppid= -p "$pid" | tr -d ' ')" = 1 ]
[ "$(stat -f %Lp "$runtime")" = 700 ]
[ ! -e "$runtime/control.sock" ]
[ ! -e "$state" ]
ps -o rss=,time= -p "$pid"
kill -TERM "$pid"
for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || exit 0; sleep 0.1; done
echo 'Bitter Computer did not quit.' >&2
exit 1
