#!/usr/bin/env bash
# Run only on a trusted Linux benchmark host, never on a shared CI runner.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -n ${GITHUB_ACTIONS:-} ]]; then echo 'Use a dedicated benchmark host.' >&2; exit 1; fi
export PI_OFFLINE=1 TMPDIR=${TMPDIR:-/var/tmp}
ulimit -Sn 16384
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export PI_CLI="$PWD/node_modules/.bin/pi"
command -v pi-extcheck
node --version
npm run pack:release -- --silent --pack-destination "$work"
archive=("$work"/*.tgz)
export BITTER_PI_TARBALL=${archive[0]}
sha256sum "$BITTER_PI_TARBALL"
ln -s "$PWD/node_modules" "$work/node_modules"
mkdir -p "$work/compiled/test"
tar xzf "$BITTER_PI_TARBALL" -C "$work/compiled" --strip-components=1
cp -R extcheck "$work/compiled/"
cp -R test/events "$work/compiled/test/"

# Keep measurements serial. Report every failing or inconclusive workload.
failed=()
run() {
  echo "== $*"
  "$@" || failed+=("$*")
}
run npm run bench:terminal -- compare --size huge --heap-mib 8192 --check
run npm run bench:terminal -- stress --check
run node benchmarks/prefix.mjs --stress
run node benchmarks/browser.mjs
names=$(node extcheck/slow.mjs | node -p 'JSON.parse(require("fs").readFileSync(0)).join(" ")')
for name in $names; do
  run pi-extcheck "$work/compiled" --pi "$PI_CLI" --scenario "$name"
done
if ((${#failed[@]})); then printf 'Did not pass: %s\n' "${failed[@]}" >&2; exit 1; fi
