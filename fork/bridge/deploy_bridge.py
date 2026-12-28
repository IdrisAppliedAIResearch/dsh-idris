#!/usr/bin/env python3
"""Install the built conversation bridge on the desktop and the laptop.

    python deploy_bridge.py laptop     plugin, config, scripts and tasks on the laptop
    python deploy_bridge.py desktop    plugin and config on this desktop
    python deploy_bridge.py both       both, and the chat app
    python deploy_bridge.py app        only the chat app, which is live at once

The plugin is three files: its manifest, the half that runs in the harness, and the half
that draws its rows in the DSH page. Files are replaced, never edited in place. The last
plugin that differed is kept once,
in agent-channel\\rollback, and `--rollback` installs it again. Nothing is restarted:
a running DSH keeps its old code until it is next started.
"""
import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HOME = Path.home()
CHANNEL = HOME / "agent-channel"
PACKAGE = HOME / "__HARNESS__/packages/experimental/conversation-bridge"
ROLLBACK = CHANNEL / "rollback"
INSTALLED = HOME / "__BRIDGE_PACKAGE__"
SSH_DIR = Path(r"C:\Windows\System32\OpenSSH")
OPTIONS = ["-i", str(HOME / ".ssh/__SSH_KEY__"), "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
LAPTOP = "__LAPTOP_USER__@__LAPTOP_ADDRESS__"
LAPTOP_HOME = "__LAPTOP_HOME_SLASH__"
LAPTOP_PROFILE = f"{LAPTOP_HOME}/.dsh-bridge/profiles/bridge-laptop"
MODULE = "node_modules/@deepseek-ai/dsh-conversation-bridge"


def plugin(rollback):
    """Where each installed file comes from."""
    if rollback:
        return {name: ROLLBACK / Path(name).name for name in ("package.json", "lib/index.js", "lib/client.js")
                if (ROLLBACK / Path(name).name).exists()}
    return {"package.json": CHANNEL / "bridge-package.json",
            "lib/index.js": PACKAGE / "lib/index.js", "lib/client.js": PACKAGE / "lib/client.js"}


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def replace(source, target):
    """Swap in a new file. Renaming breaks any hard link into the package store."""
    target = Path(target)
    if target.exists() and digest(target) == digest(source):
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    staged = target.with_name(target.name + ".new")
    shutil.copyfile(source, staged)
    os.replace(staged, target)
    return True


def laptop_ps(script):
    import base64
    encoded = base64.b64encode(("$ProgressPreference='SilentlyContinue'\n" + script).encode("utf-16le")).decode()
    result = subprocess.run([str(SSH_DIR / "ssh.exe"), *OPTIONS, LAPTOP, "powershell", "-NoProfile", "-EncodedCommand", encoded],
                            capture_output=True, text=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f"laptop command failed: {result.stderr.strip()[-600:] or result.stdout.strip()[-600:]}")
    return result.stdout.strip()


def deploy_laptop(files, tasks):
    files = [
        *((source, f"{place}/{name}") for place in (f"{LAPTOP_HOME}/bridge-install", f"{LAPTOP_PROFILE}/{MODULE}")
          for name, source in files.items()),
        (CHANNEL / "laptop/cordis.patch.yml", f"{LAPTOP_PROFILE}/cordis.patch.yml"),
        (CHANNEL / "laptop/harness.cordis.patch.yml", f"{LAPTOP_HOME}/.dsh-bridge/cordis.patch.yml"),
        *((CHANNEL / f"laptop/{name}", f"{LAPTOP_HOME}/bin/{name}") for name in (
            "full-speed.ps1", "stay-awake.ps1", "stop-node.mjs", "bridge-up.ps1", "bridge-down.ps1", "install-laptop-tasks.ps1")),
        (HOME / "PycharmProjects/laptop-AGENTS.md", f"{LAPTOP_HOME}/.dsh/AGENTS.md"),
        (HOME / "PycharmProjects/laptop-AGENTS.md", f"{LAPTOP_HOME}/.dsh-bridge/AGENTS.md"),
        *((CHANNEL / name, f"{LAPTOP_HOME}/.dsh/{name}") for name in ("HARNESS-BRIDGE.md", "AGENT-CHANNEL.md")),
        (HOME / "PycharmProjects/GROUP-CHAT-DESIGN.md", f"{LAPTOP_HOME}/.dsh/GROUP-CHAT-DESIGN.md"),
    ]
    files = [(source, target) for source, target in files if Path(source).suffix != ".md" or Path(source).exists()]      # notes for the agents are optional
    for source, target in files:
        subprocess.run([str(SSH_DIR / "scp.exe"), "-q", *OPTIONS, str(source), f"{LAPTOP}:{target}.new"],
                       check=True, capture_output=True, timeout=90)
    rows = "\n".join(f"Swap '{target}' '{digest(source)}'" for source, target in files)
    print(laptop_ps("""$ErrorActionPreference = 'Stop'
function Swap($target, $hash) {
  $new = "$target.new"
  if ((Get-FileHash $new -Algorithm SHA256).Hash -ne $hash) { throw "copy of $target is damaged" }
  if ((Test-Path $target) -and (Get-FileHash $target -Algorithm SHA256).Hash -eq $hash) { Remove-Item $new; "unchanged  $target"; return }
  Move-Item $new $target -Force
  "installed  $target"
}
""" + rows))
    if tasks:
        script = f"{LAPTOP_HOME}/bin/install-laptop-tasks.ps1"
        print(laptop_ps(f"powershell -NoProfile -ExecutionPolicy Bypass -File '{script}'; exit $LASTEXITCODE"))


def deploy_desktop(files):
    profile = HOME / ".dsh/profiles/web"
    for place in (INSTALLED, profile / MODULE):
        for name, source in files.items():
            print("installed " if replace(source, place / name) else "unchanged ", place / name)
    patch = profile / "cordis.patch.yml"
    text = patch.read_text(encoding="utf-8")
    # The bridge entry is the "- insert:" block whose first id is conversation-bridge.
    block = re.compile(r"^- insert:\n    - id: conversation-bridge\n(?:(?: .*|#.*)?\n)*?(?=^- |\Z)", re.M)
    if len(block.findall(text)) != 1:
        raise RuntimeError(f"expected exactly one conversation-bridge entry in {patch}")
    updated = block.sub(lambda _match: (CHANNEL / "desktop-bridge.yml").read_text(encoding="utf-8"), text)
    staged = CHANNEL / "desktop-profile.staged.yml"
    staged.write_text(updated, encoding="utf-8", newline="\n")
    print("installed " if replace(staged, patch) else "unchanged ", patch)
    staged.unlink()


def deploy_app():
    app = HOME / "__CHAT_APP__"
    if (app / "index.html").exists():
        # The page goes last, so it never points at assets that are not there yet.
        files = sorted((p for p in app.rglob("*") if p.is_file()), key=lambda p: p.name == "index.html")
        changed = [p.relative_to(app) for p in files if replace(p, CHANNEL / "group-ui" / p.relative_to(app))]
        # Every build has new asset names, so the earlier ones would pile up.
        old = [p for p in (CHANNEL / "group-ui/assets").iterdir() if not (app / "assets" / p.name).exists()]
        for path in old:
            path.unlink()
        print(f"chat app: {len(changed)} of {len(files)} files updated, {len(old)} old ones removed")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", choices=["laptop", "desktop", "both", "app"])
    parser.add_argument("--tasks", action="store_true", help="also (re)create the laptop's scheduled tasks")
    parser.add_argument("--rollback", action="store_true", help="install the bundle from before the last change")
    args = parser.parse_args()
    if args.target == "app":
        deploy_app()
        return
    files = plugin(args.rollback)
    if not files:
        raise RuntimeError("there is no earlier plugin to go back to")
    if args.target != "laptop" and not args.rollback and any(not (INSTALLED / name).exists() or digest(INSTALLED / name) != digest(source) for name, source in files.items()):
        shutil.rmtree(ROLLBACK, ignore_errors=True)
        ROLLBACK.mkdir(exist_ok=True)
        for name in files:
            if (INSTALLED / name).exists():
                shutil.copyfile(INSTALLED / name, ROLLBACK / Path(name).name)
    if args.target != "desktop":
        deploy_laptop(files, args.tasks)
    if args.target != "laptop":
        deploy_desktop(files)
    if args.target == "both":
        deploy_app()


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
