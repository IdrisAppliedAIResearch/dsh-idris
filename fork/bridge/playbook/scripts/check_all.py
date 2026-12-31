"""Checks in about a minute whether everything works together. Run it after an update, or when something seems odd.

    python check_all.py

It opens every page on this PC and from the laptop, tries the ports on which nothing may answer, asks the lock how it
is, looks for sessions that DSH hides by mistake (session_lists.py), whether the shared browser is there and closed to
strangers, and has both agents say hi in a quiet chat, which
it removes again with its session. Nothing else is changed and no notification is sent. It ends with 1 if something is
wrong.

What to try is in settings.json under "desktop": "pages" have to open here, "laptopPages" from the laptop as well, and
"closed" are ports that must not answer on either device. DSH's inspector (9230) is one: it runs code for everybody.
"""
import base64
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True
from common import BENCH, DESKTOP, chat, conversation, laptop, presence  # noqa: E402

wrong = []


def check(what, good, shown=''):
    print(f"{'ok  ' if good else 'FAIL'} {what}{f'   {shown}' if shown else ''}", flush=True)
    if not good:
        wrong.append(what)


def opens(address):
    try:
        with urllib.request.urlopen(address, timeout=10) as answer:
            return answer.status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError as error:
        return getattr(error, 'reason', None) or type(error).__name__


def here():
    for address in DESKTOP['pages']:
        status = opens(address)
        check(f'opens here: {address}', status == 200, '' if status == 200 else status)
    for port in DESKTOP['closed']:
        status = opens(f'http://127.0.0.1:{port}/json/version')
        check(f'closed here: port {port}', not isinstance(status, int), 'something answers' if isinstance(status, int) else '')


def there():
    """In one go, because every connection to the laptop takes a second."""
    script = '; '.join([f"$u='{address}'; try {{ $s=(Invoke-WebRequest $u -UseBasicParsing -TimeoutSec 10).StatusCode }} catch {{ $s=[int]$_.Exception.Response.StatusCode }}; \"$u $s\"" for address in DESKTOP['laptopPages']]
                       + [f"$c=New-Object Net.Sockets.TcpClient; try {{ $c.Connect('127.0.0.1',{port}); '{port} open' }} catch {{ '{port} closed' }}" for port in DESKTOP['closed']])
    for line in laptop(script).splitlines():
        what, status = line.rsplit(' ', 1)
        if what.isdigit():
            check(f'closed on the laptop: port {what}', status == 'closed', '' if status == 'closed' else 'something answers')
        else:
            check(f'opens from the laptop: {what}', status == '200', '' if status == '200' else status)


def browsers(away):
    """The shared browser is there in both DSH, and closed to whoever is not signed in."""
    ask = ("import http.client,sys;c=http.client.HTTPConnection('127.0.0.1',int(sys.argv[1]),timeout=5);"
           "c.request('GET','/api/shared-browser?session=check',headers={'Connection':'Upgrade','Upgrade':'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'AAAAAAAAAAAAAAAAAAAAAA=='});print(c.getresponse().status)")
    def tell(name, run):
        try:
            status = run()
        except Exception as error:  # noqa: BLE001 - whatever it is, it is not there
            status = type(error).__name__
        check(f'the browser is there, for you only: {name}', status == '401', '' if status == '401' else status)
    tell('desktop', lambda: subprocess.run([sys.executable, '-c', ask, '3081'], capture_output=True, text=True, timeout=20, check=True).stdout.strip())
    if not away:
        tell('laptop', lambda: laptop(f"python -c \"{ask}\" 3091").strip().splitlines()[-1])


def lock():
    """Both PCs, if they have one. It marks what is wrong with !! itself."""
    for name, program in (('the lock', '~/owner-lock/switch.mjs'), ("the laptop's lock", '~/owner-lock/laptop/laptop.mjs')):
        file = Path(program).expanduser()
        if not file.exists():
            continue
        said = subprocess.run(['node', str(file), 'status'], capture_output=True, encoding='utf-8', timeout=60).stdout
        trouble = [line.strip(' !') for line in said.splitlines() if '!!' in line or 'lock program does not run' in line]
        off = 'lock is on' not in said and "'s lock is on" not in said
        check(name, not trouble and not off, '; '.join(trouble) or ('it is OFF' if off else 'on'))


def lists(away):
    """Sessions with content that are missing from DSH's list. session_lists.py says how that can happen."""
    program = Path(__file__).with_name('session_lists.py').read_text(encoding='utf-8')
    check("DSH's list is complete", not (hidden := subprocess.run([sys.executable, '-c', program], capture_output=True, encoding='utf-8', timeout=60, check=True).stdout.split()), ', '.join(hidden))
    if not away:
        code = base64.b64encode(program.encode()).decode()
        hidden = laptop(f"python -c \"import base64; exec(base64.b64decode('{code}'))\"; if ($LASTEXITCODE) {{ 'the check itself failed' }}").splitlines()
        check("the laptop's list is complete", not hidden, ', '.join(hidden))


def agents():
    """Both answer, each once. The laptop may have to load its model first."""
    sys.path.insert(0, str(BENCH))
    import bench
    session = None
    try:
        with conversation('Check all') as made:
            path = f'/api/conversations/{made}/messages'
            for name in ('desktop', 'laptop'):
                start, answer = time.time(), ''
                chat('POST', path, {'text': f'@{name} say hi in one word'})
                while not answer and time.time() - start < 180:
                    time.sleep(1)
                    answer = next((message['text'] for message in chat('GET', path)['messages'] if message['sender'] == name), '')
                check(f'the {name} answers in the chat', bool(answer), f'{time.time() - start:.0f} s: {answer[:40]}')
            registry = json.loads((Path(DESKTOP['chatData']).expanduser() / 'conversations.json').read_text(encoding='utf-8'))
            session = next((item.get('sessionId') for item in (registry if isinstance(registry, list) else registry.get('conversations', [])) if item.get('id') == made), None)
    finally:
        if session:
            time.sleep(2)
            bench.sign_in().rpc('session/delete', {'request': {'sessionId': session, 'stopActivity': True}})


here()
away = presence() == 'offline'
if away:
    check('the laptop is there', False, 'off, asleep or away')
else:
    there()
browsers(presence() != 'online')      # the laptop's DSH may be off
lock()
lists(away)
agents()
print(f"\n{len(wrong)} thing(s) are wrong: {'; '.join(wrong)}" if wrong else '\nEverything works.')
sys.exit(1 if wrong else 0)
