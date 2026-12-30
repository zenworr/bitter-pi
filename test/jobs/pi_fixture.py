"""Offline CLI fixture for the jobs RPC and TUI tests."""
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
TARBALL = os.getenv("BITTER_PI_TARBALL")
JOBS_INDEX = "src/jobs/index.cjs" if TARBALL else "src/jobs/index.ts"


def jobs_cli(home):
    # Exercise package discovery and reload without copying siblings or local dependencies.
    pkg = home / "pkg"
    entry = "./extensions/jobs.ts"
    if TARBALL:
        with tarfile.open(TARBALL) as archive:
            for path in (Path("package.json"), Path(entry), Path(JOBS_INDEX)):
                (pkg / path).parent.mkdir(parents=True, exist_ok=True)
                (pkg / path).write_bytes(archive.extractfile(f"package/{path}").read())
    else:
        (pkg / "extensions").mkdir(parents=True)
        shutil.copyfile(ROOT / "package.json", pkg / "package.json")
        shutil.copyfile(ROOT / entry, pkg / entry)
        shutil.copytree(ROOT / "src/jobs", pkg / "src/jobs")
        shutil.copytree(ROOT / "src/shared", pkg / "src/shared")
    manifest = json.loads((pkg / "package.json").read_text())
    assert manifest["pi"]["extensions"].count(entry) == 1, f"Expected one {entry} in pi.extensions"
    manifest["pi"]["extensions"] = [entry]
    (pkg / "package.json").write_text(json.dumps(manifest))
    cli = os.getenv("PI_CLI")
    if cli:
        cmd = [str(Path(shutil.which(cli) or cli).resolve())]
    else:
        cmd = ["node", str(ROOT / "node_modules/.bin/pi")]
    env = {
        "HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": tempfile.gettempdir(),
        "PI_CODING_AGENT_DIR": str(home / "agent"), "PI_OFFLINE": "1",
    }
    return [*cmd, "--no-approve", "--no-session", "--no-mcp", "--no-skills", "--no-context-files", "-e", str(pkg)], env
