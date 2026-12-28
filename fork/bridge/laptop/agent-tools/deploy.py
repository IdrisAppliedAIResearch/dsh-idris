#!/usr/bin/env python3
"""Copy the laptop agent's own commands and DSH plugin to the laptop, and install what is missing.

    python deploy.py            copy and install (safe to run again)
    python deploy.py --copy     only copy

A running agent keeps the plugin it started with. Commands in bin are used at once.
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAPTOP = "__LAPTOP_USER__@__LAPTOP_ADDRESS__"
OPTIONS = ["-o", "LogLevel=ERROR", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-i", str(Path.home() / ".ssh/__SSH_KEY__")]
FILES = {"setup": ["install.ps1", "python-packages.txt", "withdraw-sandbox-label.ps1"],
         "bin": [f"bin/{path.name}" for path in sorted((HERE / "bin").iterdir()) if path.is_file()],
         "plugin": [f"plugin/{path.name}" for path in sorted((HERE / "plugin").iterdir()) if path.is_file()]}


def main():
    folders = " & ".join(rf"if not exist C:\agent-tools\{folder} mkdir C:\agent-tools\{folder}" for folder in FILES)
    subprocess.run(["ssh", *OPTIONS, LAPTOP, folders], check=True)
    for folder, names in FILES.items():
        subprocess.run(["scp", "-q", *OPTIONS, *[str(HERE / name) for name in names], f"{LAPTOP}:C:/agent-tools/{folder}/"], check=True)
        print(f"copied     {folder}: {', '.join(Path(name).name for name in names)}")
    if "--copy" not in sys.argv:
        raise SystemExit(subprocess.run(["ssh", *OPTIONS, LAPTOP, r"powershell -NoProfile -ExecutionPolicy Bypass -File C:\agent-tools\setup\install.ps1"]).returncode)


if __name__ == "__main__":
    main()
