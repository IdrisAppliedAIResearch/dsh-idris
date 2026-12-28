"""gui: see and use the laptop's desktop. Works only while someone is signed in.

    gui windows                       open windows
    gui tree ["part of a title"]      the controls of the windows, with their numbers
    gui read                          the text that is on the screen now
    gui shot <file.png>               a picture of the screen
    gui click <number> ["title"]      press a control; numbers are those of gui tree with the same title
    gui type <number> <text> ["title"]
    gui open <program.exe>
    gui close "part of a title"

The helper behind it runs in the signed-in user's session, only for the length of one command.
"""
import io
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

import psutil

HELPER, TASK = "http://127.0.0.1:8766", "GuiHelper"
HIDDEN = subprocess.CREATE_NO_WINDOW


def ask(path, body=None, timeout=60):
    call = urllib.request.Request(HELPER + path, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(call, timeout=timeout) as answer:
            data = answer.read()
            return data if answer.headers["Content-Type"] == "image/png" else json.loads(data)
    except urllib.error.HTTPError as error:
        raise SystemExit(f"gui: {json.loads(error.read()).get('error', error)}")


def running():
    try:
        return bool(ask("/health", timeout=2))
    except OSError:
        return False


def start():
    """True when this command started the helper, and so has to stop it."""
    if running():
        return False
    if not any(process.info["name"].lower() == "explorer.exe" for process in psutil.process_iter(["name"]) if process.info["name"]):
        raise SystemExit("gui: nobody is signed in to the laptop, so there is no desktop to see or use.")
    done = subprocess.run(["schtasks", "/run", "/tn", TASK], capture_output=True, text=True, creationflags=HIDDEN)
    for _ in range(40):
        if running():
            return True
        time.sleep(0.5)
    stop()
    raise SystemExit(f"gui: the helper did not start. {done.stderr.strip()}")


def stop():
    subprocess.run(["schtasks", "/end", "/tn", TASK], capture_output=True, creationflags=HIDDEN)
    for process in psutil.process_iter(["name", "cmdline"]):
        if process.info["name"] == "python.exe" and any("gui-helper.py" in part for part in process.info["cmdline"] or []):
            process.kill()


def run(verb, rest):
    title = lambda at: rest[at] if len(rest) > at else ""
    if verb == "windows":
        return "\n".join(window["title"] for window in ask("/gui/tree", {"max_elements": 0})["windows"] if window["title"]) or "no open windows"
    if verb == "tree":
        found = ask("/gui/tree", {"max_elements": 300, "window_contains": title(0)})
        rows = [f"{item['index']:4} {item['control_type']} {item['name']!r} in {item['window'][:50]!r}" for item in found["elements"] if item["name"] or item["patterns"]]
        return "\n".join(rows + found["errors"][:3]) or "no controls found"
    if verb in ("read", "shot"):
        picture = ask("/gui/screenshot", {})
        if verb == "shot":
            with open(rest[0], "wb") as file:
                file.write(picture)
            return f"saved {rest[0]}"
        from PIL import Image
        from totext import read_picture
        return read_picture(Image.open(io.BytesIO(picture))) or "no text on the screen; it may be locked or off"
    if verb == "click":
        return json.dumps(ask("/gui/act", {"action": "click", "index": int(rest[0]), "window_contains": title(1)}))
    if verb == "type":
        return json.dumps(ask("/gui/act", {"action": "type", "index": int(rest[0]), "text": rest[1], "window_contains": title(2)}))
    if verb == "open":
        return json.dumps(ask("/gui/launch", {"exe": rest[0]}))
    if verb == "close":
        return json.dumps(ask("/gui/close_window", {"title_contains": rest[0]}))
    raise SystemExit(__doc__)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 2 or sys.argv[1] not in ("windows", "tree", "read", "shot", "click", "type", "open", "close"):
        raise SystemExit(__doc__)
    mine = start()
    try:
        print(run(sys.argv[1], sys.argv[2:]))
    except IndexError:
        raise SystemExit(__doc__)
    finally:
        if mine:
            stop()
