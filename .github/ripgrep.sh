#!/usr/bin/env bash
# pi-extcheck's sandbox sees /usr/bin, not the runner's full PATH. Avoid a
# complete apt index refresh on every disposable Linux runner.
set -euo pipefail
test -x /usr/bin/rg && exit 0
name=ripgrep-16.0.0-x86_64-unknown-linux-musl
cd "$RUNNER_TEMP"
curl --retry 3 -fsSL "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/$name.tar.gz" -o rg.tar.gz
echo '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0  rg.tar.gz' | sha256sum -c -
tar -xzf rg.tar.gz "$name/rg"
sudo install "$name/rg" /usr/bin/rg
