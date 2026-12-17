"""Offline CLI fixture for the jobs RPC and TUI tests."""
import json
import os
from pathlib import Path
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[2]


def jobs_cli(home):
    # Exercise package discovery and reload without copying siblings or local dependencies.
    pkg = home / "pkg"
    manifest = json.loads((ROOT / "package.json").read_text())
    entry = "./extensions/jobs.ts"
    assert manifest["pi"]["extensions"].count(entry) == 1, f"Expected one {entry} in pi.extensions"
    manifest["pi"]["extensions"] = [entry]
    (pkg / "extensions").mkdir(parents=True)
    (pkg / "package.json").write_text(json.dumps(manifest))
    shutil.copyfile(ROOT / entry, pkg / entry)
    shutil.copytree(ROOT / "src/jobs", pkg / "src/jobs")
    (pkg / "src/shared").mkdir()
    for file in ("activity.ts", "snapshots.cjs", "panel.cjs", "display.cjs", "settings.ts", "workers.ts", "children.ts", "usage.ts"):
        shutil.copyfile(ROOT / "src/shared" / file, pkg / "src/shared" / file)

    cli = os.getenv("PI_CLI")
    if cli:
        cmd = [str(Path(shutil.which(cli) or cli).resolve())]
    else:
        cmd = ["node", str(ROOT / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
    env = {
        "HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": tempfile.gettempdir(),
        "PI_CODING_AGENT_DIR": str(home / "agent"), "PI_OFFLINE": "1",
    }
    return [*cmd, "--no-approve", "--no-session", "--no-mcp", "--no-skills", "--no-context-files", "-e", str(pkg)], env
