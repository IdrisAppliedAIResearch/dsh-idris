"""What every script here needs: the settings, the laptop over SSH, the lock for it, the chat and the phone page."""
import base64
import contextlib
import html
import json
import re
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILE = HERE.parent / 'settings.json'
if not FILE.exists() and not {'-h', '--help'} & set(sys.argv):
    raise SystemExit(f'Copy settings.example.json to {FILE.name} next to it and enter your own values first.')
SETTINGS = json.loads((FILE if FILE.exists() else FILE.with_name('settings.example.json')).read_text(encoding='utf-8'))
LAPTOP, MODEL, AGENT, DESKTOP = (SETTINGS[part] for part in ('laptop', 'model', 'agent', 'desktop'))
BENCH = Path(DESKTOP['bench']).expanduser()
OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-i', str(Path(LAPTOP['key']).expanduser())]
SSH, SCP = ['ssh'], ['scp']

sys.stdout.reconfigure(encoding='utf-8')            # answers contain characters a Windows console code page does not have


def say(*words):
    print(time.strftime('%H:%M:%S'), *words, flush=True)


# ---- the laptop ----

def laptop(script, timeout=120):
    """Run a short piece of PowerShell on the laptop and return what it prints. Its errors end this program."""
    start = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n"
    encoded = base64.b64encode((start + script).encode('utf-16le')).decode()
    if len(encoded) > 7500:                         # the laptop's command line ends at about 8,000 characters
        raise ValueError('too long for a command line: copy it as a file instead')
    done = subprocess.run([*SSH, *OPTIONS, LAPTOP['ssh'], 'powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
                          capture_output=True, timeout=timeout)
    if done.returncode:
        raise SystemExit(f'The laptop: {errors(done.stderr) or done.stdout.decode("utf-8", "replace").strip() or done.returncode}')
    return done.stdout.decode('utf-8', 'replace').strip()


def errors(raw):
    """What PowerShell complained about, unpacked, and without the warnings of ssh."""
    text = raw.decode('utf-8', 'replace')
    packed = html.unescape(''.join(re.findall(r'<S S="Error">(.*?)</S>', text)).replace('_x000D__x000A_', '\n'))
    lines = packed.splitlines() + [line for line in text.splitlines() if not line.startswith(('**', '#<', '<Objs'))]
    return ' '.join(line.strip() for line in lines if line.strip() and not line.strip().startswith('+ '))[:600]


@contextlib.contextmanager
def workplace(*files):
    """A folder of its own on the laptop with these files, gone at the end."""
    folder = f"{LAPTOP['home']}/AppData/Local/Temp/device-playbook"
    laptop(f"Remove-Item '{folder}' -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force '{folder}' | Out-Null")
    try:
        subprocess.run([*SCP, '-q', *OPTIONS, *map(str, files), f"{LAPTOP['ssh']}:{folder}/"], check=True, capture_output=True, timeout=120)
        yield folder
    finally:
        try:
            laptop(f"Remove-Item '{folder}' -Recurse -Force -ErrorAction SilentlyContinue")
        except (SystemExit, subprocess.TimeoutExpired):
            say(f'The laptop does not answer, so {folder} is still there. The next test removes it.')


def run_file(path, *arguments, timeout=900):
    """Run a PowerShell file that is on the laptop. Yields its lines as they come."""
    command = subprocess.list2cmdline(['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.replace('/', '\\'), *map(str, arguments)])
    process = subprocess.Popen([*SSH, *OPTIONS, LAPTOP['ssh'], command], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    end = time.time() + timeout
    try:
        for raw in process.stdout:
            yield raw.decode('utf-8', 'replace').rstrip()
            if time.time() > end:
                raise SystemExit('The laptop did not finish in time.')
        if process.wait(30):
            raise SystemExit(f'The laptop: {errors(process.stderr.read()) or process.returncode}')
    finally:
        process.kill()


def source():
    """Where a test server takes the model's settings from: its Strata profile, or the scheduled task of a llama-server."""
    return ['-Profile', MODEL['profile'], '-Strata', MODEL['strata']] if MODEL.get('profile') else ['-Task', MODEL['task']]


@contextlib.contextmanager
def reserved(note):
    """Have the laptop alone. The test bench waits while runs/hold exists, and this waits while runs/busy does."""
    hold, busy = BENCH / 'runs/hold', BENCH / 'runs/busy'
    hold.parent.mkdir(parents=True, exist_ok=True)
    told = False
    while True:
        try:
            with open(hold, 'x', encoding='utf-8') as lock:
                lock.write(f'{time.strftime("%H:%M:%S")} {note}\n')
            break
        except FileExistsError:
            if not told:
                say('waiting for the laptop, which is reserved:', hold.read_text(encoding='utf-8').strip())
                told = True
            time.sleep(3)
    try:
        while busy.exists():
            time.sleep(2)
        yield
    finally:
        hold.unlink(missing_ok=True)


@contextlib.contextmanager
def model_unloaded():
    """The GPU to ourselves. Afterwards the usual model is back if it was loaded, and none is if it was not."""
    loaded = laptop(f"try {{ (Invoke-RestMethod {MODEL['url']}/health -TimeoutSec 5).status }} catch {{ 'none' }}") == 'ok'
    used = int(laptop('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits'))
    if used > 1000 and not loaded:
        raise SystemExit(f'Something other than the usual model holds {used} MB of the GPU. Unload it first.')
    say('unloading the model' if loaded else 'no model is loaded')
    laptop(f"& {MODEL['stop']} | Out-Null", 240)
    try:
        yield
    finally:
        say('loading the usual model again' if loaded else 'leaving no model loaded, as before')
        laptop(f"& {MODEL['start' if loaded else 'stop']} | Out-Null", 300)


# ---- the chat ----

def http(base, method, path, body=None, headers=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(base + path, data, {'Content-Type': 'application/json', 'Origin': base, **(headers or {})}, method=method)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def chat(method, path, body=None):
    token = Path(__file__).resolve().parents[2] / 'ui.token'      # what the chat asks for, unless its login is off
    return http(DESKTOP['chat'], method, path, body, {'X-UI-Token': token.read_text().strip()} if token.exists() else {})


def presence():
    """What the chat says about the laptop: online, stopped, starting or offline."""
    return chat('GET', '/api/state')['presence']['laptop']['state']


@contextlib.contextmanager
def conversation(title):
    """A chat for a test, removed at the end with its history."""
    made = chat('POST', '/api/conversations', {'title': title, 'quiet': True})['conversation']['id']      # no notifications
    try:
        yield made
    finally:
        chat('DELETE', f'/api/conversations/{made}')
        (Path(DESKTOP['chatData']).expanduser() / f'deleted/{made}.json').unlink(missing_ok=True)


def ask(made, text, limit=240):
    """Send a message as the person would. Returns the seconds until the laptop answered, and its answer."""
    path = f'/api/conversations/{made}/messages'
    before, start, shown = len(chat('GET', path)['messages']), time.time(), None
    chat('POST', path, {'text': text})
    while time.time() - start < limit:
        now = chat('GET', path)
        answers = [message for message in now['messages'][before:] if message['sender'] == 'laptop']
        turn = (now['turns'] or [{}])[-1]
        state = f"{turn.get('state')} {turn.get('detail') or ''}".strip()
        if state != shown:
            say('   ', state)
            shown = state
        if answers:
            return round(time.time() - start), answers[0]['text'].replace('\n', ' ')[:160]
        time.sleep(1)
    raise SystemExit('The laptop did not answer in time.')


# ---- the phone page ----

def page():
    """The laptop as the open phone page sees it."""
    return http(DESKTOP['phonePage'], 'GET', '/api/status?laptop=1').get('laptop') or {}


def press(action, confirmation=None):
    """Press one of the page's laptop buttons."""
    token = http(DESKTOP['phonePage'], 'GET', '/api/status')['csrf']
    body = {'action': action, 'request_id': str(uuid.uuid4()), 'quiet': True, **({'confirmation': confirmation} if confirmation else {})}
    return http(DESKTOP['phonePage'], 'POST', '/api/laptop-action', body, {'X-Control-Token': token})
