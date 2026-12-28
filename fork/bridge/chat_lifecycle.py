#!/usr/bin/env python3
"""Turn the shared desktop/laptop chat on or off.

The chat lives inside DSH, so this only starts or stops DSH and tells the bridge
to ready or free the laptop. The bridge does the rest: the laptop connection,
the laptop harness and model, and the tailnet address all come and go with it.
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

CONTROL = "http://127.0.0.1:4098"
BRIDGE = "http://127.0.0.1:4100"
TOKEN = Path(__file__).with_name("ui.token")      # what the chat asks for, unless its login is off
DESKTOP_MODEL = "muse"


def request(url, body=None, headers=None, timeout=15):
    data = None if body is None else json.dumps(body).encode()
    signed_in = {"X-UI-Token": TOKEN.read_text().strip()} if url.startswith(BRIDGE) and TOKEN.exists() else {}
    call = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json", **signed_in, **(headers or {})})
    try:
        with urllib.request.urlopen(call, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")
        try:
            detail = json.loads(detail).get("error", detail)
        except ValueError:
            pass
        raise RuntimeError(detail) from None


def control(action, **extra):
    """Run one Desktop Controls action and wait for it to finish."""
    status = request(f"{CONTROL}/api/status")
    ident = str(uuid.uuid4())
    request(f"{CONTROL}/api/action", {"action": action, "model": DESKTOP_MODEL, "request_id": ident, **extra},
            {"Origin": CONTROL, "X-Control-Token": status["csrf"]})
    deadline = time.time() + 900
    while time.time() < deadline:
        job = request(f"{CONTROL}/api/status").get("job") or {}
        if job.get("id") == ident and job.get("state") != "running":
            if job.get("state") == "error":
                raise RuntimeError(f"{action}: {job.get('message')}")
            return
        time.sleep(1)
    raise RuntimeError(f"{action} did not finish")


def bridge_state():
    try:
        return request(f"{BRIDGE}/api/state", timeout=5)["presence"]
    except (OSError, RuntimeError, KeyError):
        return None


def wait_for(check, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        state = bridge_state()
        if state is not None and check(state):
            return state
        time.sleep(1)
    return bridge_state()


def turn_on(skip_laptop):
    if bridge_state() is None:
        control("dsh_start")
        if wait_for(lambda _state: True, 60) is None:
            raise RuntimeError("DSH is running but the chat did not come up; see llm-control\\logs\\dsh-web-*.err.log")
    if not skip_laptop:
        request(f"{BRIDGE}/api/laptop/wake", {})
    if not any(item.get("state") == "ready" for item in request(f"{CONTROL}/api/status").get("running", [])):
        control("start")
    state = bridge_state() if skip_laptop else wait_for(lambda s: s["laptop"]["model"]["state"] == "ready", 180)
    laptop = state["laptop"]
    print("Desktop ready.")
    if skip_laptop:
        return 0
    if laptop["model"]["state"] == "ready":
        print("Laptop ready.")
        return 0
    print(f"Laptop not ready: {laptop['state']}. {laptop.get('detail', '')} Messages to it will wait.")
    return 0


def turn_off(keep_laptop, stop_desktop_model):
    if bridge_state() is not None:
        if not keep_laptop:
            try:
                request(f"{BRIDGE}/api/laptop/release", {}, timeout=200)
                print("Laptop freed.")
            except RuntimeError as error:
                print(f"Laptop left as it is: {error}")
        control("dsh_stop", confirmation="STOP DSH")
        print("DSH and the chat stopped.")
    if stop_desktop_model:
        control("stop", confirmation="STOP MODELS")
        print("Desktop model stopped.")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="action", required=True)
    on = commands.add_parser("on", help="start DSH and get both agents ready")
    on.add_argument("--skip-laptop", action="store_true", help="leave the laptop alone")
    off = commands.add_parser("off", help="free the laptop and stop DSH")
    off.add_argument("--keep-laptop", action="store_true", help="leave the laptop agent and its model running")
    off.add_argument("--stop-desktop-model", action="store_true")
    args = parser.parse_args()
    try:
        return turn_on(args.skip_laptop) if args.action == "on" else turn_off(args.keep_laptop, args.stop_desktop_model)
    except (OSError, RuntimeError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
