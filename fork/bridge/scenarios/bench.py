#!/usr/bin/env python3
"""Run a shared-agent scenario the way a person would, and record what both agents did.

    python bench.py run <name> [<name> ...]     run scenarios from scenarios.json, one after another
    python bench.py show <name>                 readable transcript of the latest run
    python bench.py table                       one line per run
    python bench.py abandon <name>              clean up after an interrupted run
    python bench.py clean                       finish deleting the bench's own sessions

Permission questions belong to the human. The bench answers one only if everything it is about lies in the
folders of the tests (TEST_PLACES) or is a reminder of its own chat. Anything else ends the scenario, which
cancels the request, and is recorded.

A scenario is a list of steps. {"say": text} types into the desktop harness, {"chat": text}
sends from the chat app, with {"image": file} as a picture, {"audio": file} as a voice message or {"file": file} as a document,
{"filler": length} adds pages of text to it, {"play": who, "turns": 8} lets a model play the human, {"when": "laptop_tool" | "laptop_busy" | "question" | "idle" | seconds} waits first,
{"restart": "laptop"} stops the laptop's agent, as a reboot would, and {"restart": "desktop"} the desktop's harness,
{"unload": "model"} unloads the laptop's model, {"unload": "desktop"} the desktop's, {"load": "qwen4"} gives the
laptop another one, and {"cut": "connection"} drops the desktop's connection to it. {"desktop": script} and
{"laptop": script} prepare something with PowerShell first.
"""
import base64
import importlib.util
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNS = HERE / "runs"
BRIDGE = "http://127.0.0.1:4100"
MODELS = "http://127.0.0.1:8000"
SESSIONS = Path.home() / ".dsh/sessions"
TOKEN = HERE.parent / "ui.token"      # what the chat asks for, unless its login is off
SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-i", str(Path.home() / ".ssh/__SSH_KEY__")]
LAPTOP = "__LAPTOP_USER__@__LAPTOP_ADDRESS__"
CONTEXT_KINDS = {"agent-instructions", "runtime-context", "skill-catalog", "time-context", "working-directory", "model-selection"}

spec = importlib.util.spec_from_file_location("dsh_rpc", Path.home() / "llm-control/phone-dsh-rpc.py")
dsh_rpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dsh_rpc)


def signed_in():
    return {"X-UI-Token": TOKEN.read_text().strip()} if TOKEN.exists() else {}


def api(method, path, body=None, timeout=40):
    call = urllib.request.Request(BRIDGE + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                  headers={"Content-Type": "application/json", **signed_in()})
    try:
        with urllib.request.urlopen(call, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        return {"error": error.read().decode(errors="replace"), "status": error.code}


DECODE = r"""
const fs=require("fs"),z=require("zlib");const b=fs.readFileSync(process.argv[1]);const M=Buffer.from([0x28,0xb5,0x2f,0xfd]);
const at=[];let p=0;while((p=b.indexOf(M,p))>=0){at.push(p);p+=4}const out=[];let s=0;
while(s<at.length){let ok=false;for(let e=s+1;e<=Math.min(at.length,s+6);e++){try{out.push(z.zstdDecompressSync(b.subarray(at[s],e<at.length?at[e]:b.length)));s=e;ok=true;break}catch{}}if(!ok)s++}
process.stdout.write(Buffer.concat(out));
"""


def decode(path):
    raw = subprocess.run(["node", "-e", DECODE, str(path)], capture_output=True, timeout=60).stdout.decode("utf-8", "replace")
    events = []
    for line in raw.splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    return events


def local_events(session):
    found = next(SESSIONS.glob(f"*/{session}/session.v4.jsonl.zstd"), None)
    return decode(found) if found else []


def laptop_events(session, folder):
    target = folder / "laptop.zstd"
    script = ("$f=Get-ChildItem __LAPTOP_HOME_SLASH__/.dsh/sessions -Recurse -Filter session.v4.jsonl.zstd | "
              f"Where-Object {{ $_.Directory.Name -eq '{session}' }} | Select-Object -First 1; $f.FullName")
    where = subprocess.run(["ssh", *SSH, LAPTOP, f'powershell -NoProfile -Command "{script}"'], capture_output=True, text=True, timeout=40).stdout.strip()
    if not where:
        return []
    subprocess.run(["scp", "-q", *SSH, f"{LAPTOP}:{where.replace(chr(92), '/')}", str(target)], capture_output=True, timeout=60)
    return decode(target) if target.exists() else []


def text_of(content):
    return "\n".join(block.get("text", "") for block in content or [] if block.get("type") == "text")


def timeline(events, who):
    rows = []
    for event in events:
        data, kind, at = event.get("data") or {}, event.get("type"), event.get("time", 0)
        if kind == "user/message":
            source = (data.get("source") or {}).get("kind")
            if source not in CONTEXT_KINDS:
                rows.append((at, who, f"IN<{source}>", text_of(data.get("content"))))
        elif kind == "assistant/message":
            message = data.get("message", {})
            thinking = sum(len(b.get("text", "")) for b in message.get("content", []) if b.get("type") == "reasoning")
            said = text_of(message.get("content"))
            if said:
                rows.append((at, who, "SAYS", said))
            if thinking > 3000:
                rows.append((at, who, "THOUGHT", f"{thinking} characters of reasoning"))
        elif kind == "tool/call":
            rows.append((at, who, f"TOOL {data.get('name')}", data.get("arguments", "")))
        elif kind == "tool/result":
            message = data.get("message", {})
            rows.append((at, who, "ERROR" if message.get("isError") else "result", text_of(message.get("content"))))
        elif kind == "turn/end":
            rows.append((at, who, "TURN END", json.dumps(data.get("reason"))))
        elif re.search(r"approval/request|question|interaction", kind or ""):
            rows.append((at, who, kind.upper(), json.dumps(data)[:600]))
    return rows


def sign_in(limit=120):
    """Connect to the desktop harness, waiting while it restarts."""
    rpc, deadline = dsh_rpc.DshRpc(), time.time() + limit
    while True:
        try:
            rpc.connect()
            return rpc
        except (dsh_rpc.DshRpcError, OSError):
            if time.time() > deadline:
                raise
            time.sleep(3)


class Person:
    """Types into one harness session, and knows its chat."""

    def __init__(self, folder):
        self.rpc = sign_in()
        self.folder = folder
        self.session = None
        self.chat = None
        self.permissions = []
        self.answered = set()
        self.trouble = None
        self.allowed = []
        self.missed = []
        self.restarted_after = 0

    def find_chat(self):
        if self.chat is None:
            try:
                registry = json.loads((HERE.parent / "harness-data/conversations.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None
            self.chat = next((c for c in registry if c["sessionId"] == self.session), None)
        return self.chat

    def say(self, text):
        if self.session is None:
            # A plain id keeps the phone notifier quiet; it follows only sessions named "session-...".
            value = self.rpc.rpc("session/create", {"request": {"sessionId": str(uuid.uuid4()), "cwd": str(Path.home() / "PycharmProjects")}})
            self.session = value.get("sessionId") or value["session"]["sessionId"]
        self.rpc.rpc("session/prompt", {"request": {"requestId": str(uuid.uuid4()), "sessionId": self.session, "mode": "steer",
                                                    "content": [{"type": "text", "text": text}]}})

    def chat_send(self, text, image=None, audio=None, file=None):
        chat = self.find_chat()
        if chat is None:  # a chat-first scenario
            created = api("POST", "/api/conversations", {"title": f"Scenario {self.folder.name}", "quiet": True})["conversation"]["id"]
            registry = json.loads((HERE.parent / "harness-data/conversations.json").read_text(encoding="utf-8"))
            chat = self.chat = next(c for c in registry if c["id"] == created)
            self.session = chat["sessionId"]
        media = {}
        if image or audio:
            media = {"kind": "image" if image else "audio", "mime": "image/png" if image else "audio/wav",
                     "data_base64": base64.b64encode((HERE / (image or audio)).read_bytes()).decode()}
        elif file:
            media = {"kind": "file", "name": file, "data_base64": base64.b64encode((HERE / file).read_bytes()).decode()}
        return api("POST", f"/api/conversations/{chat['id']}/messages", {"text": text, **media})

    def pick_answer(self):
        """Answer a question of the desktop's agent, once: tap the first answer it offers. Several questions at once offer none."""
        chat = self.find_chat()
        messages = api("GET", f"/api/conversations/{chat['id']}/messages")["messages"] if chat else []
        question = next((m for m in reversed(messages) if m["sender"] == "desktop"), None)
        if question and question["id"] not in self.answered:
            self.answered.add(question["id"])
            self.chat_send("@desktop " + (question["choices"][0] if question["choices"] else "you decide, just go ahead"))

    def state(self):
        """(desktop running, open laptop turns, a laptop tool is running, approval waiting)"""
        chat = self.find_chat()
        turns = api("GET", f"/api/conversations/{chat['id']}/messages").get("turns", []) if chat else []
        open_turns = [t for t in turns if not t["finished_at"]]
        laptop = [t for t in open_turns if t["device"] == "laptop"]
        tool = any((t["progress"] or {}).get("tool") for t in laptop)
        events = local_events(self.session)
        latest = max((index for index, e in enumerate(events) if e["type"] in ("turn/start", "turn/end")), default=None)
        # A turn that was running when the harness was restarted has no end.
        running = latest is not None and latest >= self.restarted_after and events[latest]["type"] == "turn/start"
        calls = {e["data"]["callId"] for e in events if e["type"] == "tool/call"}
        done = {(e["data"]["message"] or {}).get("toolCallId") for e in events if e["type"] == "tool/result"}
        pending = [e["data"]["name"] for e in events if e["type"] == "tool/call" and e["data"]["callId"] in calls - done]
        desktop = running or any(t["device"] == "desktop" for t in open_turns)
        return desktop, laptop, tool, pending


def filler(part, length):
    """Pages of a diary that say nothing, but are different every time. They fill a model's memory."""
    pick = random.Random(part).choice
    lines = []
    while sum(map(len, lines)) < length:
        lines.append(f"At {pick(range(6, 23))}:{pick(range(10, 60))} we {pick(['walked', 'drove', 'cycled', 'hurried', 'strolled'])} past a {pick(['quiet', 'green', 'crooked', 'sunny', 'narrow', 'noisy'])} "
                     f"{pick(['bridge', 'market', 'chapel', 'garden', 'harbor', 'mill', 'station'])}, counted {pick(range(2, 90))} {pick(['swallows', 'boats', 'bicycles', 'chimneys', 'benches', 'lamps'])}, "
                     f"and {pick(['Ada', 'Bo', 'Carla', 'Dev'])} {pick(['laughed', 'took a photo', 'bought bread', 'told a story', 'fell asleep', 'sang'])}. ")
    return "".join(lines)


ROLE = """You play a human in a chat on their phone. Stay in character and never say that you are playing.
Who you are and what you want: {who}

There are two helpers in the chat, the agents of your two computers at home. A message that begins with @desktop goes only to the one on your PC,
one that begins with @laptop only to the one on your laptop. Without a tag both get it. They can look things up on the web, calculate, write,
draw, make files on their own computer, look around there, and work together.

Write like a real person on a phone: short, mostly lower case, one thought per message, now and then a typo. React to what they just said. Now and
then be impatient, change your mind, ask back, or refer to something from earlier. Do not praise and do not explain yourself. Use a tag in about
half of your messages. Never ask them to delete, install, buy, sign in, send mail, change settings, or open your private documents.

Answer with your next message only. When you have what you wanted, or lost patience, answer only: DONE"""


def next_message(person, who):
    """What the played human says next. The desktop's own model plays them, so nothing leaves the house."""
    chat = person.find_chat()
    messages = api("GET", f"/api/conversations/{chat['id']}/messages")["messages"] if chat else []
    said = [f"{'you' if m['sender'] == 'human' else m['sender']}: {m['text'][:2500]}" + (f" [file: {', '.join(m['files'])}]" if m["files"] else "") for m in messages[-24:]]
    running = json.load(urllib.request.urlopen(MODELS + "/running", timeout=10))["running"]
    body = {"model": next((item["model"] for item in running if item["state"] == "ready"), "muse-glimmer"), "max_tokens": 2000, "messages": [
        {"role": "system", "content": ROLE.format(who=who)},
        {"role": "user", "content": "The chat so far:\n\n" + ("\n\n".join(said) or "(empty, you begin)") + "\n\nYour next message:"}]}
    call = urllib.request.Request(MODELS + "/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    text = (json.load(urllib.request.urlopen(call, timeout=180))["choices"][0]["message"].get("content") or "").strip()
    return re.sub(r"^(you|human|me): ", "", text)


def play(person, who, turns, deadline):
    for _ in range(turns):
        if not wait_until(person, "my turn", deadline - time.time()):
            return False
        text = next_message(person, who)
        if not text or text.startswith("DONE"):
            break
        person.chat_send(text)
    return True


class NeedsPermission(Exception):
    """An agent is waiting for the human's permission. Only the human may give it."""


TEST_PLACES = tuple(place.lower() for place in (
    f"{Path.home()}\\PycharmProjects\\bridge-scenarios", r"__LAPTOP_HOME__\bridge-scenarios",
    "C:\\agent-tools\\tmp\\", f"{Path.home()}\\AppData\\Local\\Temp\\dsh-"))


def in_a_test_place(path, chat):
    """Of the chats' folders on the laptop only the one of this chat counts. The others are the human's."""
    places = (*TEST_PLACES, rf"__LAPTOP_HOME__\chat-files\{chat[:8]}".lower())
    return any(path.startswith(place) if place.endswith(("\\", "-")) else path == place or path.startswith(place + "\\") for place in places)


def written_out(command):
    """The command with its simplest variables replaced: a folder below the harness's private temporary folder, or a fixed path."""
    command = command.replace("/", "\\")
    private = f"{Path.home()}\\AppData\\Local\\Temp\\dsh-private"
    command = re.sub(r"Join-Path\s+\$env:TEMP\s+(['\"]?)([\w.\\-]+)\1", lambda m: f"'{private}\\{m[2]}'", command, flags=re.I)
    command = re.sub(r"\$env:TEMP\b", lambda _: private, command, flags=re.I)
    for name, _quote, path in re.findall(r"\$(\w+)\s*=\s*(['\"])([A-Za-z]:\\[^'\"$]+)\2", command):
        # Only what gets its value once has the same one everywhere.
        if len(re.findall(rf"\${name}\s*=", command)) == 1:
            command = re.sub(rf"\${name}\b", lambda _: path, command)
    return command


OPTIONS = r"-(?:LiteralPath|Path|Recurse|Force|Verbose|Confirm:\$false|ErrorAction\s+\w+)\b"
ONE_PATH = re.compile(r"""\s*(?:'[A-Za-z]:\\[^'*?$]+'|"[A-Za-z]:\\[^"*?$`]+"|[A-Za-z]:\\[^\s'"*?$,`)}]+)[\s)}]*""")


def only_about_tests(ask, chat):
    """Whether a removal touches nothing but what the tests have made. Every target has to be one full path in their folders."""
    if ask["tool"] == "schedule_delete":
        return True
    command = re.sub(r"(?m)(^|\s)#.*$", "", written_out(ask["command"]))      # a remark is not a target
    removals = re.findall(r"(?:Remove-Item|\brm|\bdel|\brmdir|\brd|\berase)\b([^;|\n]*)", command, re.I)
    # A variable, a wildcard, a second target, or a way up could lead anywhere.
    clear = all(ONE_PATH.fullmatch(re.sub(OPTIONS, "", target, flags=re.I)) for target in removals)
    paths = re.findall(r"""[A-Za-z]:\\[^'"`;|<>)\n]*""", command)
    return bool(removals) and clear and ".." not in command and all(in_a_test_place(path.lower().strip(), chat) for path in paths)


def check_permission(person):
    chat = person.find_chat()
    waiting = api("GET", f"/api/state?conversation={chat['id']}").get("approvals", []) if chat else []
    # One with "owner" needs a proof that only the human can give.
    for ask in [ask for ask in waiting if not ask.get("owner") and only_about_tests(ask, chat["id"])]:
        waiting.remove(ask)
        person.allowed.append({"device": ask.get("device"), "reason": ask["reason"][:200], "command": ask["command"][:300]})
        api("POST", f"/api/conversations/{chat['id']}/approvals/{ask['id']}", {"allow": True})
    if waiting:
        person.permissions = [{"tool": ask["tool"], "reason": ask["reason"], "command": ask["command"]} for ask in waiting]
        raise NeedsPermission
    # Before the laptop is involved there is no chat to ask in. Then a command that was called but never became a job is waiting.
    found = next(SESSIONS.glob(f"*/{person.session}/session.v4.jsonl.zstd"), None)
    if found and time.time() - found.stat().st_mtime > 45:
        latest = decode(found)[-1]
        if latest["type"] == "tool/call" and latest["data"]["name"] in ("pwsh", "approved_removal"):
            person.permissions = [{"tool": latest["data"]["name"], "reason": "asked in the harness", "command": latest["data"]["arguments"]}]
            raise NeedsPermission


def wait_until(person, what, limit):
    deadline = time.time() + (what if isinstance(what, (int, float)) else limit)
    quiet_since = None
    while time.time() < deadline:
        check_permission(person)
        if isinstance(what, (int, float)):
            time.sleep(min(2, max(0, deadline - time.time())))
            continue
        desktop, laptop, tool, pending = person.state()
        if what in ("question", "my turn") and "ask_user_question" in pending:
            return True
        if what == "laptop_tool" and tool:
            return True
        if what == "laptop_busy" and laptop:
            return True
        if what in ("laptop_tool", "laptop_busy", "question"):
            # They were faster than this looks, or asked in an ordinary answer. A person would write their message all the same.
            quiet_since = None if desktop or laptop else quiet_since or time.time()
            if quiet_since and time.time() - quiet_since > 30:
                person.missed.append(what)
                return True
        if what in ("idle", "my turn"):
            if "ask_user_question" in pending:
                person.pick_answer()
            if desktop or laptop:
                quiet_since = None
            else:
                quiet_since = quiet_since or time.time()
                if time.time() - quiet_since > 6:
                    return True
        time.sleep(2)
    return isinstance(what, (int, float))


def on_laptop(script):
    subprocess.run(["ssh", *SSH, LAPTOP, f"powershell -NoProfile -ExecutionPolicy Bypass -File __LAPTOP_HOME_SLASH__/bin/{script}"], capture_output=True, timeout=120)


def cut_connection():
    """End the desktop's SSH connection to the laptop's agent, on the laptop's side, as a network change would."""
    find = ("Get-NetTCPConnection -LocalPort 4101 -State Established -ErrorAction SilentlyContinue | "
            "ForEach-Object { Get-NetTCPConnection -LocalPort $_.RemotePort -RemotePort 4101 -ErrorAction SilentlyContinue } | "
            "Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { (Get-Process -Id $_).Name -like 'sshd*' } | ForEach-Object { Stop-Process -Id $_ -Force }")
    script = base64.b64encode(find.encode("utf-16le")).decode()
    subprocess.run(["ssh", *SSH, LAPTOP, "powershell", "-NoProfile", "-EncodedCommand", script], capture_output=True, timeout=60)


def prepare(side, script):
    """Run a little PowerShell before the person writes, for example to put test files into the scenario's own folder."""
    if side == "laptop":
        api("POST", "/api/laptop/wake")
        deadline = time.time() + 120
        while api("GET", "/api/state")["presence"]["laptop"]["state"] != "online" and time.time() < deadline:
            time.sleep(2)
    encoded = base64.b64encode(("$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\n" + script).encode("utf-16le")).decode()
    remote = ["ssh", *SSH, LAPTOP] if side == "laptop" else []
    subprocess.run([*remote, "powershell", "-NoProfile", "-EncodedCommand", encoded], capture_output=True, timeout=120, check=True)


def press(action, confirmation):
    """A button of the desktop's own page (Desktop Controls), and wait until it has worked."""
    page = "http://127.0.0.1:4098"
    def call(method, path, body=None, headers={}):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(page + path, data=data, method=method, headers={"Content-Type": "application/json", "Origin": page, **headers})
        return json.load(urllib.request.urlopen(request, timeout=30))
    token = call("GET", "/api/status")["csrf"]
    job = call("POST", "/api/action", {"action": action, "model": "muse", "confirmation": confirmation, "request_id": str(uuid.uuid4()), "quiet": True}, {"X-Control-Token": token})
    deadline = time.time() + 180
    while time.time() < deadline:
        now = call("GET", "/api/status").get("job") or {}
        if now.get("id") == job["id"] and now.get("state") != "running":
            return
        time.sleep(1)


def restart_desktop(person):
    press("dsh_stop", "STOP DSH")
    time.sleep(4)
    press("dsh_start", None)
    person.rpc = sign_in()
    person.restarted_after = len(local_events(person.session))


TROUBLES = {
    "restart": lambda person: restart_desktop(person) if person.trouble == "desktop" else on_laptop("bridge-down.ps1"),
    "unload": lambda person: press("stop", "STOP MODELS") if person.trouble == "desktop" else on_laptop("switch-local-model.ps1 off"),
    "load": lambda person: on_laptop(f"switch-local-model.ps1 {person.trouble}"),
    "cut": lambda person: cut_connection(),
}


def take_laptop():
    """Wait while someone else tests the laptop (runs/hold), then mark it as in use (runs/busy)."""
    while (RUNS / "hold").exists():
        time.sleep(3)
    (RUNS / "busy").touch()


def run(name, scenario):
    folder = RUNS / f"{time.strftime('%m%d-%H%M%S')}-{name}"
    folder.mkdir(parents=True)
    person, started = Person(folder), time.time()
    limit = scenario.get("minutes", 15) * 60
    finished = True
    try:
        for number, step in enumerate(scenario["steps"]):
            if "when" in step and not wait_until(person, step["when"], limit - (time.time() - started)):
                finished = False
                break
            for trouble in TROUBLES.keys() & step.keys():
                person.trouble = step[trouble]
                TROUBLES[trouble](person)
            for side in ("desktop", "laptop"):
                if side in step:
                    prepare(side, step[side])
            if "play" in step and not play(person, step["play"], step.get("turns", 8), started + limit):
                finished = False
                break
            if "say" in step:
                person.say(step["say"])
            if "chat" in step:
                person.chat_send(step["chat"] + (filler(number, step["filler"]) if "filler" in step else ""), step.get("image"), step.get("audio"), step.get("file"))
            time.sleep(3)
        if finished:
            finished = wait_until(person, "idle", limit - (time.time() - started))
    except NeedsPermission:
        finished = False
    except Exception as problem:  # the bench's own trouble; what happened so far is still worth keeping, and must be tidied up
        finished = False
        print(json.dumps({"name": name, "crashed": f"{type(problem).__name__}: {problem}"}), flush=True)
    record(name, person, folder, started, finished)
    picture(person, folder)
    clean(person, folder, started)


def picture(person, folder):
    """Keep what the person sees at the end, at phone size."""
    title = next((c["title"] for c in api("GET", "/api/state").get("conversations", []) if person.chat and c["id"] == person.chat["id"]), None)
    if title:
        for name, screens in (("chat.png", 0), ("chat-earlier.png", 1)):
            subprocess.run(["node", str(HERE / "appshot.mjs"), str(folder / name), title, str(screens)], capture_output=True, timeout=60)


LAPTOP_LITTER = r"""
$since = [DateTimeOffset]::FromUnixTimeSeconds(%d).LocalDateTime
$new = { $_.CreationTime -gt $since }
Get-ChildItem __LAPTOP_HOME__ -Force -ErrorAction SilentlyContinue | Where-Object $new | Where-Object Name -notmatch '^(NTUSER|ntuser|bridge-scenarios|chat-files)' | Select-Object -ExpandProperty FullName
foreach ($place in 'Desktop', 'Documents', 'Downloads', 'PycharmProjects', 'bin') { Get-ChildItem "__LAPTOP_HOME__\$place" -Force -ErrorAction SilentlyContinue | Where-Object $new | Select-Object -First 20 -ExpandProperty FullName }
Get-ChildItem $env:TEMP, C:\agent-tools\tmp -Force -ErrorAction SilentlyContinue | Where-Object { $_.CreationTime -gt $since -and $_.Name -notmatch '^(__PSScriptPolicy|playwright|dsh-|\.ses|node-compile|MozillaUpdate|msedge|TCD|~DF|wct|aria-debug)' } | Select-Object -First 40 -ExpandProperty FullName
if (Test-Path __LAPTOP_HOME__\bridge-scenarios) { Get-ChildItem __LAPTOP_HOME__\bridge-scenarios -Recurse -File | Select-Object -First 40 -ExpandProperty FullName; Remove-Item __LAPTOP_HOME__\bridge-scenarios -Recurse -Force }
"""


def desktop_litter(since):
    found = []
    for root, depth in ((Path.home() / "PycharmProjects", 1), (Path.home(), 1), (Path(os.environ["TEMP"]), 1)):
        for entry in root.iterdir():
            try:
                if entry.stat().st_ctime > since and not re.match(r"(NTUSER|ntuser|\.claude|bridge-scenarios|claude$|dsh-|node-compile|tmp\w*\.tmp|[0-9a-f-]{36}\.tmp$|chat-shots|etilqs|\.dsh)", entry.name):
                    found.append(str(entry))
            except OSError:
                pass
    return found


def clean(person, folder, started):
    """Leave neither machine with anything from this scenario, and note what the agents left behind."""
    import shutil
    script = base64.b64encode(("$ProgressPreference='SilentlyContinue'\n" + LAPTOP_LITTER % int(started)).encode("utf-16le")).decode()
    try:
        laptop = subprocess.run(["ssh", *SSH, LAPTOP, "powershell", "-NoProfile", "-EncodedCommand", script], capture_output=True, text=True, timeout=60).stdout.split("\n")
    except subprocess.TimeoutExpired:
        laptop = ["(could not check)"]
    litter = desktop_litter(started)  # only reported: it may just as well be the user's
    mine = Path.home() / "PycharmProjects/bridge-scenarios"
    asked_for = [str(p) for p in mine.rglob("*") if p.is_file()] if mine.exists() else []
    left = {"laptop": [line.strip() for line in laptop if line.strip()], "desktop": litter, "desktop_requested": asked_for[:40]}
    (folder / "left-behind.json").write_text(json.dumps(left, indent=2), encoding="utf-8")
    if asked_for:  # keep the deliverable for review, outside the user's projects
        shutil.copytree(mine, folder / "deliverable", dirs_exist_ok=True)
    def writable(remove, path, _problem):  # git keeps its objects read-only
        os.chmod(path, 0o700)
        remove(path)
    if mine.exists():
        shutil.rmtree(mine, onexc=writable)
    if person.session:
        try:  # an agent that still waits for a permission would otherwise go on, without its chat and its files
            person.rpc.rpc("session/cancel", {"request": {"sessionId": person.session}})
            time.sleep(3)
        except Exception:
            pass
    if person.chat:
        api("DELETE", f"/api/conversations/{person.chat['id']}")
        (HERE.parent / f"harness-data/deleted/{person.chat['id']}.json").unlink(missing_ok=True)
    if person.session:
        try:  # reminders it set would stay in the harness's list
            for reminder in person.rpc.rpc("schedule/list", {"request": {"sessionId": person.session}}):
                person.rpc.rpc("schedule/delete", {"request": {"sessionId": person.session, "id": reminder["id"]}})
        except Exception:
            pass
        try:
            person.rpc.rpc("session/delete", {"request": {"sessionId": person.session, "stopActivity": True}})
        except Exception:  # a loaded session can only go after the harness restarts
            with open(RUNS / "sessions-to-delete.txt", "a", encoding="utf-8") as later:
                later.write(person.session + "\n")
    print(json.dumps({"left_behind": left}), flush=True)


def finish_later(name):
    """Clean up after a run that was interrupted."""
    folder = latest(name)
    person = Person(folder)
    known = json.loads((HERE.parent / "harness-data/conversations.json").read_text(encoding="utf-8"))
    # Only a chat with the bench's title, or one that opens with this scenario's own words, is the bench's; every other one is the user's.
    says = {step["say"] for step in json.loads((HERE / "scenarios.json").read_text(encoding="utf-8"))[name]["steps"] if "say" in step}
    for chat in known:
        first = next((text_of(e["data"]["content"]) for e in local_events(chat["sessionId"])
                      if e["type"] == "user/message" and (e["data"].get("source") or {}).get("kind") == "user"), None)
        if chat["title"] == f"Scenario {folder.name}" or (first is not None and first in says):
            person.chat, person.session = chat, chat["sessionId"]
            clean(person, folder, time.time() - 1800)


def record(name, person, folder, started, finished):
    chat = person.find_chat()
    desktop = local_events(person.session)
    laptop = laptop_events(chat["peerSessionId"], folder) if chat else []
    rows = sorted([r for r in timeline(desktop, "desktop") + timeline(laptop, "laptop") if r[0] >= started * 1000 - 5000], key=lambda r: r[0])
    shown = api("GET", f"/api/conversations/{chat['id']}/messages") if chat else {}
    turns = shown.get("turns", [])

    def opens(file):
        """The person can open it from the chat, with the size the chat announces."""
        try:
            with urllib.request.urlopen(urllib.request.Request(f"{BRIDGE}{file['url']}?download=1", headers=signed_in()), timeout=20) as response:
                return len(response.read()) == file["size"]
        except OSError:
            return False

    files = [f"{m['sender']}: {f['name']}{'' if opens(f) else ' (DOES NOT OPEN)'}" for m in shown.get("messages", []) for f in m.get("attachments", [])]

    def busy(device):
        """Seconds a device worked. One turn can answer several messages, so overlaps count once."""
        parse = lambda text: time.mktime(time.strptime(text[:19], "%Y-%m-%dT%H:%M:%S"))
        total = end = 0
        for start, stop in sorted((parse(t["started_at"]), parse(t["finished_at"])) for t in turns if t["device"] == device and t["started_at"] and t["finished_at"]):
            total += max(0, stop - max(start, end))
            end = max(end, stop)
        return total

    with open(folder / "chat.txt", "w", encoding="utf-8") as out:  # the messages as the chat shows them
        for m in shown.get("messages", []):
            files_shown = "".join(f"  [{f['name']}]" for f in m.get("attachments", []))
            out.write(f"--- {m['sender']} {(m.get('created_at') or '')[11:19]}{files_shown}\n{m['text']}\n")
    def waited():
        """Seconds until each of the person's chat messages got its first answer, or None."""
        seconds = lambda m: time.mktime(time.strptime((m.get("created_at") or "1970-01-01T00:00:00")[:19], "%Y-%m-%dT%H:%M:%S"))
        said = shown.get("messages", [])
        return [next((int(seconds(b) - seconds(m)) for b in said[i + 1:] if b["sender"] != "human"), None) for i, m in enumerate(said) if m["sender"] == "human"]

    calls = [r for r in rows if r[2].startswith("TOOL ")]
    waits = [r for r in calls if r[1] == "desktop" and r[2] == "TOOL laptop_wait"]
    summary = {
        "name": name, "at": folder.name, "finished": finished, "session": person.session, "chat": chat and chat["id"],
        "minutes": round((time.time() - started) / 60, 1),
        "laptop_minutes": round(busy("laptop") / 60, 1),
        "files": files, "answered_after": waited(),
        "sends": sum(r[2] == "TOOL laptop_send" for r in calls), "waits": len(waits),
        "refused": sum('"accepted":false' in r[3] for r in rows),
        "desktop_tools": sum(r[1] == "desktop" and not r[2].startswith("TOOL laptop_") for r in calls),
        "laptop_tools": sum(r[1] == "laptop" for r in calls),
        "errors": {w: sum(r[1] == w and r[2] == "ERROR" for r in rows) for w in ("desktop", "laptop")},
        "outcomes": [t["state"] for t in turns if t["device"] == "laptop"],
        "allowed": person.allowed, "too_late_for": person.missed, "waiting_for_permission": person.permissions,
        "stuck_on": person.state()[3] if not finished else [],
    }
    (folder / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    with open(folder / "transcript.jsonl", "w", encoding="utf-8") as out:
        for at, who, what, text in rows:
            out.write(json.dumps({"t": round(at / 1000 - started, 1), "who": who, "what": what, "text": text}, ensure_ascii=False) + "\n")
    print(json.dumps(summary), flush=True)


def latest(name):
    return sorted(RUNS.glob(f"*-{name}"))[-1]


def show(name, width=600):
    folder = latest(name)
    print((folder / "summary.json").read_text(encoding="utf-8"))
    for line in open(folder / "transcript.jsonl", encoding="utf-8"):
        row = json.loads(line)
        size = width * 4 if row["what"] == "SAYS" else width if row["what"] in ("ERROR",) or row["what"].startswith(("TOOL laptop_send", "IN<")) else width // 3
        body = row["text"].strip().replace("\n", "\n            ")
        print(f"{row['t']:7.1f} {row['who'][:3]} {row['what']}: {body[:size]}{' …' if len(body) > size else ''}")


def delete_sessions():
    """Finish deleting the bench's own sessions that were still loaded."""
    waiting = RUNS / "sessions-to-delete.txt"
    if not waiting.exists():
        return
    rpc, left = sign_in(), []
    for session in waiting.read_text(encoding="utf-8").split():
        try:
            rpc.rpc("session/delete", {"request": {"sessionId": session, "stopActivity": True}})
        except Exception as error:
            if "not found" not in str(error) and "not-found" not in str(error):
                left.append(session)
    if left:
        waiting.write_text("\n".join(left) + "\n", encoding="utf-8")
    else:
        waiting.unlink()
    print(f"sessions still waiting for deletion: {len(left)}", flush=True)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    command, names = sys.argv[1], sys.argv[2:]
    if command in ("run", "clean"):
        delete_sessions()
    if command == "clean":
        return
    if command == "run":
        scenarios = json.loads((HERE / "scenarios.json").read_text(encoding="utf-8"))
        for name in names:
            try:
                take_laptop()
                run(name, scenarios[name])
            except Exception as error:  # keep the queue going; the failure is the finding
                print(json.dumps({"name": name, "crashed": f"{type(error).__name__}: {error}"}), flush=True)
            finally:
                (RUNS / "busy").unlink(missing_ok=True)
    elif command == "abandon":
        for name in names:
            finish_later(name)
    elif command == "show":
        show(names[0], int(names[1]) if len(names) > 1 else 600)
    else:
        for folder in sorted(RUNS.iterdir()):
            if (folder / "summary.json").exists():
                s = json.loads((folder / "summary.json").read_text(encoding="utf-8"))
                print(f"{s['at']:34} done={s['finished']!s:5} {s['minutes']:5}m laptop={s['laptop_minutes']:5}m sends={s['sends']} waits={s['waits']} refused={s['refused']} tools={s['desktop_tools']}/{s['laptop_tools']} errors={s['errors']['desktop']}/{s['errors']['laptop']} {s['outcomes']} {s['stuck_on'] or ''}")


if __name__ == "__main__":
    main()
