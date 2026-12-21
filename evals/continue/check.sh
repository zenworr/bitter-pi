#!/usr/bin/env bash
# Offline only. Run from the repository root, outside the model's workspace.
set -euo pipefail
ref=b1271954d9461a6dcebb0c08f58a6cd336d9f1d0
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" PI_CODING_AGENT_DIR="$scratch/agent" PI_OFFLINE=1
ln -s "$PWD/node_modules" "$scratch/node_modules"

reference() {
  GIT_INDEX_FILE="$scratch/index" git --work-tree="$scratch" restore --source="$ref" --worktree -- "$@"
}

test=test/jobs/javascript.test.mjs
reference "$test" test/shared/listing.mjs
check() {
  # Failed assertions may leave a saved image behind.
  TMPDIR="$scratch" node --test --test-reporter=tap \
    --test-name-pattern='stopping a program retains|job deadlines interrupt' "$scratch/$test"
}

if (( $# )); then
  cp -R "$1/src" "$1/extensions" "$1/package.json" "$scratch/"
  check
else
  reference src extensions package.json
  check

  # Update the in-memory tail but skip writing the log after an abort.
  jobs="$scratch/src/jobs/javascript.cjs"
  sed 's/out.write(bytes);/if (!signal.aborted) out.write(bytes);/' "$jobs" > "$scratch/wrong.cjs"
  mv "$scratch/wrong.cjs" "$jobs"
  if check > "$scratch/result" || [[ $(grep -c 'ERR_ASSERTION' "$scratch/result") != 2 ]]; then
    cat "$scratch/result" >&2
    echo 'Expected the tail-only fix to fail both output checks' >&2
    exit 1
  fi
  echo 'Tail-only fix rejected: both saved logs lost emitted output.'
fi
