"""An end-to-end check of the laptop's own DSH page, over the address the phone uses.

    python laptop_dsh.py                 a chat that uses the browser, the web research and the shell, then the voice input
    python laptop_dsh.py --delete <id>   delete a test chat that was still in use

Start DSH on the laptop first (phone page, Laptop), and its model.

What it proves: that a copied DSH really works on the laptop, plugins included, and that voice input stays off the GPU.

How to read it: the steps of the chat follow with the seconds since the question. All three tools must return a result,
not an error, and the answer must hold the page's heading "Example Domain", a Python version and a Node version. The
spoken sentence must come back word by word, and the GPU numbers before and during it must be equal.
Measured on 2026-12-27: the chat took 44 s; the first sentence 3.2 s, the second 1.4 s, 1.5 GB of normal memory.

The page signs in on behalf of everybody who reaches it, so this needs no password. That is also why the address must
stay inside your own network.
"""
import argparse
import base64
import concurrent.futures
import json
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
import wave
from pathlib import Path

from common import BENCH, LAPTOP, OPTIONS, SCP, laptop, reserved, say

SENTENCE = 'Please remind me to water the plants on Saturday morning, and order more coffee.'
QUESTION = ('Quick check, three things, one short line each: 1) open https://example.com with browser_open and give me its heading. '
            '2) use research_search to find the newest stable Python version. 3) run "node --version" in the shell.')


def rpc(method, arguments=None, timeout=60):
    body = {'type': 'client-request', 'rpcId': str(uuid.uuid4()), 'method': method, 'payload': {'args': arguments or {}}}
    request = urllib.request.Request(f"{LAPTOP['dshPage']}/api/{method}", json.dumps(body).encode(), {'Content-Type': 'application/json', 'Origin': LAPTOP['dshPage']})
    result = json.load(urllib.request.urlopen(request, timeout=timeout))['result']
    if not result.get('ok'):
        raise RuntimeError(f"{method}: {(result.get('error') or {}).get('message')}")
    return result.get('value')


def delete(session):
    try:
        rpc('session/delete', {'request': {'sessionId': session, 'stopActivity': True}})
        say('the test chat is deleted')
    except RuntimeError as error:                       # DSH keeps a chat open that it has loaded
        say(f'{error}. Stop and start DSH on the laptop, then: python laptop_dsh.py --delete {session}')


def events(session, folder):
    """The chat's own log, copied from the laptop."""
    where = laptop(f"(Get-ChildItem '{LAPTOP['dshSessions']}' -Recurse -Filter session.v4.jsonl.zstd | Where-Object {{ $_.Directory.Name -eq '{session}' }}).FullName")
    if not where:
        return []
    target = Path(folder) / 'session.zstd'
    subprocess.run([*SCP, '-q', *OPTIONS, f"{LAPTOP['ssh']}:{where.replace(chr(92), '/')}", str(target)], check=True, capture_output=True, timeout=60)
    return bench.decode(target)


def try_chat(folder):
    session, start, found = str(uuid.uuid4()), time.time(), []
    rpc('session/create', {'request': {'sessionId': session, 'cwd': f"{LAPTOP['home']}/PycharmProjects".replace('/', '\\')}})
    try:
        rpc('session/prompt', {'request': {'requestId': str(uuid.uuid4()), 'sessionId': session, 'mode': 'steer', 'content': [{'type': 'text', 'text': QUESTION}]}})
        while time.time() - start < 400 and not any(event['type'] == 'turn/end' for event in found):
            time.sleep(6)
            found = events(session, folder)
        for at, _, what, text in bench.timeline(found, 'laptop'):
            say(f'{at / 1000 - start:5.0f} s {what} | {text[:300]}'.replace('\n', ' / '))
        header = next((event['data']['header'] for event in found if event['type'] == 'request/header'), {})
        say(f"model {header.get('config', {}).get('model')}, {len(header.get('tools', []))} tools")
    finally:
        delete(session)


def spoken(folder):
    """The sentence as a plain recording: 16 kHz, one channel, 16 bits. The voice service accepts nothing else."""
    raw, plain = Path(folder) / 'raw.wav', Path(folder) / 'plain.wav'
    script = ("Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; "
              "$f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono); "
              f"$s.SetOutputToWaveFile('{raw}',$f); $s.Speak('{SENTENCE}'); $s.Dispose()")
    subprocess.run(['powershell', '-NoProfile', '-Command', script], check=True, capture_output=True)
    with wave.open(str(raw)) as source:
        sound = source.readframes(source.getnframes())
    with wave.open(str(plain), 'wb') as target:         # Windows writes a longer header, which is refused
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(16000)
        target.writeframes(sound)
    return base64.b64encode(plain.read_bytes()).decode()


def try_voice(folder):
    look = '[int](nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits)'
    audio = spoken(folder)
    with concurrent.futures.ThreadPoolExecutor() as pool:
        for _ in range(2):
            before = laptop(look)
            highest = pool.submit(laptop, f'$most=0; 1..30 | ForEach-Object {{ $now={look}; if ($now -gt $most) {{ $most=$now }}; Start-Sleep -Milliseconds 200 }}; $most')
            time.sleep(2)                               # until the laptop watches
            start = time.time()
            heard = rpc('speech/transcribe', {'request': {'audioBase64': audio}}, 180)['text']
            say(f'heard after {time.time() - start:.1f} s: {heard} | GPU memory {before} MB before, at most {highest.result()} MB during it')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--delete', metavar='ID')
    args = parser.parse_args()
    if args.delete:
        delete(args.delete)
        return
    global bench
    sys.path.insert(0, str(BENCH))
    import bench
    with reserved("check of the laptop's DSH"), tempfile.TemporaryDirectory() as folder:
        try_chat(folder)
        try_voice(folder)


if __name__ == '__main__':
    main()
