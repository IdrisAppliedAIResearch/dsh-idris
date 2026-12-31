#!/usr/bin/env python3
"""Claude's side of the chat with the person alone (chat app, "Claude").

    python claude_chat.py wait                 ends as soon as the person has written something new, and prints it
    python claude_chat.py say "text" [...]     writes; --file PATH (repeatable), --choice TEXT (repeatable), --push [TITLE]
                                               also to the phone, --working if work goes on, --stdin takes the text from there
    python claude_chat.py working on|off       "typing" in the chat
    python claude_chat.py last [N]             the last messages, both sides

For a Claude Code session: run `wait` in the background. Its end wakes the session, also between turns, with the
person's words. Then start `wait` again at once. Nothing gets lost in between: what was picked up last is remembered.
While `wait` runs, the chat shows Claude as online. A restart of DSH only makes it wait.
"""
import argparse
import calendar
import importlib.util
import json
import os
import sys
import time
import urllib.error
import urllib.error
import urllib.request
from pathlib import Path

BASE = 'http://127.0.0.1:4100'
HERE = Path(__file__).resolve().parent
CURSOR = HERE / 'harness-data' / 'claude-seen'
MEDIA = Path(os.environ.get('LOCALAPPDATA', HERE)) / 'Temp' / 'claude-chat'
LINK = 'https://__DESKTOP_HOST__:8446/group/?chat='
NOTIFIER = Path.home() / 'llm-control' / 'notify-watcher.py'      # of desktop-controls; only --push needs it
sys.stdout.reconfigure(encoding='utf-8')
sys.stdin.reconfigure(encoding='utf-8')


def sign_in():
    """What the chat's login asks for. Read every time, because it can change while `wait` runs."""
    token = HERE / 'ui.token'
    return {'X-UI-Token': token.read_text(encoding='utf-8').strip()} if token.exists() else {}


def call(path, body=None, timeout=40):
    request = urllib.request.Request(BASE + path, None if body is None else json.dumps(body).encode(), {**sign_in(), **({'Content-Type': 'application/json'} if body is not None else {})})
    with urllib.request.urlopen(request, timeout=timeout) as answer:
        return json.loads(answer.read())


def chat():
    return call('/api/conversations', {'title': 'Claude', 'with': 'claude'})['conversation']['id']


def patient(work, minutes=12 * 60):
    """DSH restarts now and then, and the chat with it."""
    end = time.time() + minutes * 60
    while True:
        try:
            return work()
        except urllib.error.HTTPError as error:
            # An answer, and a clear one: not signed in, or the chat is gone. Waiting would not change it.
            if error.code < 500 or time.time() > end:
                raise
        except OSError as error:
            refused = isinstance(error, urllib.error.HTTPError) and error.code < 500      # it is there, and says no
            if refused or time.time() > end:
                raise
            time.sleep(3)


def fetch(url, name):
    MEDIA.mkdir(parents=True, exist_ok=True)
    target = MEDIA / name
    with urllib.request.urlopen(urllib.request.Request(BASE + url, headers=sign_in()), timeout=60) as answer:
        target.write_bytes(answer.read())
    return target


def shown(message):
    """What the person sent, with pictures and files as paths."""
    parts = [message['text']] if message['text'].strip() else []
    if message['kind'] == 'audio':
        parts.append(f"[Voice message] {message.get('heard') or '(the words could not be made out)'}")
    if message.get('media_url') and message['kind'] == 'image':
        parts.append(f"[Picture] {fetch(message['media_url'], message['id'] + '.' + (message.get('mime') or 'image/jpeg').split('/')[-1])}")
    for item in message.get('attachments') or []:
        parts.append(f"[File] {fetch(item['url'], message['id'][:8] + '-' + Path(item['name']).name)}")
    source = 'the phone' if message.get('via') else 'a program on this desktop, NOT the phone'
    return f"{time.strftime('%H:%M:%S')} from {source}:\n" + '\n'.join(parts)


def wait():
    chat_id = patient(chat)
    seen = int(CURSOR.read_text()) if CURSOR.exists() else 0
    version = 0
    while True:
        state = patient(lambda: call(f'/api/state?as=claude&conversation={chat_id}&since={version}&wait=20'))
        version = state['version']
        new = [m for m in state.get('messages') or [] if m['sender'] == 'human' and m['sequence'] > seen]
        # The words of a recording come a few seconds later.
        if any(m['kind'] == 'audio' and not m.get('heard') for m in new) and time.time() - calendar.timegm(time.strptime(new[-1]['created_at'][:19], '%Y-%m-%dT%H:%M:%S')) < 60:
            time.sleep(2)
            version = 0
            continue
        if new:
            CURSOR.write_text(str(new[-1]['sequence']))
            call(f'/api/conversations/{chat_id}/guest', {'read': [m['id'] for m in new], 'working': True})
            print('\n\n'.join(shown(m) for m in new))
            return


def say(args):
    text = sys.stdin.read() if args.stdin else ' '.join(args.text)
    gone = [name for name in args.file or [] if not Path(name).is_file()]
    if gone:
        sys.exit(f"Nothing was sent, this file does not exist: {', '.join(gone)}")
    chat_id = patient(chat, 3)
    message = patient(lambda: call(f'/api/conversations/{chat_id}/guest', {
        'text': text, 'files': [str(Path(f).resolve()) for f in args.file or []], 'working': args.working, **({'choices': args.choice} if args.choice else {})}), 3)['message']
    pushed = ''
    if args.push is not None:
        try:
            spec = importlib.util.spec_from_file_location('notify_watcher', NOTIFIER)
            watcher = importlib.util.module_from_spec(spec)
            sys.path.insert(0, str(NOTIFIER.parent))
            spec.loader.exec_module(watcher)
            pushed = ', pushed' if watcher.push(args.push or 'Claude', text.strip()[:900], 4, LINK + chat_id) else ', the push FAILED'
        except (OSError, ImportError) as error:
            pushed = f', NOT pushed: {error}'
    print(f"sent as message {message['sequence']}{pushed}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('wait')
    saying = commands.add_parser('say')
    saying.add_argument('text', nargs='*')
    saying.add_argument('--stdin', action='store_true')
    saying.add_argument('--file', action='append')
    saying.add_argument('--choice', action='append')
    saying.add_argument('--working', action='store_true')
    saying.add_argument('--push', nargs='?', const='')
    commands.add_parser('working').add_argument('state', choices=['on', 'off'])
    commands.add_parser('last').add_argument('count', nargs='?', type=int, default=10)
    args = parser.parse_args()
    if args.command == 'wait':
        wait()
    elif args.command == 'say':
        say(args)
    elif args.command == 'working':
        call(f'/api/conversations/{chat()}/guest', {'working': args.state == 'on'})
    else:
        for m in call(f'/api/conversations/{chat()}/messages?limit={args.count}')['messages']:
            print(f"{m['created_at'][11:19]}Z {m['sender']} {m['status']}: {m['text'][:400]}")


if __name__ == '__main__':
    main()
