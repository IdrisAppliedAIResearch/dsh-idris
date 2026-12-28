"""Compares two ways of running the model on real steps of the laptop's agent, several times each.

    python repeat_steps.py record <scenario> <name> --contains <text>
                                        save the step in the bench's latest run of this scenario whose answer or tool
                                        call contains the text; it goes to recordings\\<name>.json
    python repeat_steps.py run <name,name> --times 4 --vary "usual={}" --vary "other={\\"top_k\\": 40}"
                                        repeat the steps, each variant with the same seeds, and print medians

What it proves: whether a change really makes the agent faster. A single run does not. On 2026-12-27 one run each said
30 s against 18 s for a short command; four runs each said 15 s against 12 s of writing, and for a third kind of step
the difference was zero.

How to read it: compare the medians, and look at the spread of the single numbers before you believe them. Reading is
left out on purpose; the prompt is only read once. The laptop's model must be loaded.

This only measures. It sends the variant with the request and changes nothing on the laptop. Do not change the user's
thinking level, temperature or sampling, however good the numbers look: ask first (playbook, section 2).
Recordings contain the agent's instructions and the paths of this machine, so git ignores them.
"""
import argparse
import contextlib
import json
import socket
import statistics
import subprocess
import sys
import time
import urllib.request

from common import BENCH, HERE, LAPTOP, MODEL, OPTIONS, SSH, reserved, say

RECORDINGS = HERE / 'recordings'


def text_of(content):
    return '\n'.join(block.get('text', '') for block in content or [] if block.get('type') == 'text')


def record(scenario, name, contains):
    sys.path.insert(0, str(BENCH))
    import bench
    runs = sorted((BENCH / 'runs').glob(f'*-{scenario}/laptop.zstd'))
    if not runs:
        raise SystemExit(f'There is no run of {scenario} yet. Start it with bench.py.')
    events = bench.decode(runs[-1])
    tools = next(event for event in events if event['type'] == 'request/header')['data']['header']['tools']
    messages = []
    for event in events:
        data = event.get('data') or {}
        if event['type'] == 'system/message' and not messages:
            messages.append({'role': 'system', 'content': text_of(data['message']['content'])})
        elif event['type'] == 'user/message':
            messages.append({'role': 'user', 'content': text_of(data.get('content'))})
        elif event['type'] == 'tool/result':
            messages.append({'role': 'tool', 'tool_call_id': data['message']['toolCallId'], 'content': text_of(data['message']['content'])})
        elif event['type'] == 'assistant/message':
            content = data['message']['content']
            calls = [block for block in content if block.get('type') == 'tool-call']
            if contains in text_of(content) + ''.join(call['arguments'] for call in calls):
                RECORDINGS.mkdir(exist_ok=True)
                body = {'messages': messages, 'tools': [{'type': 'function', 'function': {key: tool[key] for key in ('name', 'description', 'parameters')}} for tool in tools]}
                (RECORDINGS / f'{name}.json').write_text(json.dumps(body), encoding='utf-8')
                say(f'{name}: the step after {len(messages)} messages, {len(json.dumps(body)) // 1000} KB')
                return
            messages.append({'role': 'assistant', 'content': text_of(content), 'reasoning_content': ''.join(block.get('text', '') for block in content if block.get('type') == 'reasoning'),
                             **({'tool_calls': [{'id': call['id'], 'type': 'function', 'function': {'name': call['name'], 'arguments': call['arguments']}} for call in calls]} if calls else {})})
    raise SystemExit('No step contains this text.')


@contextlib.contextmanager
def tunnel():
    """The laptop's model server under an address on this machine."""
    with socket.socket() as free:
        free.bind(('127.0.0.1', 0))
        port = free.getsockname()[1]
    process = subprocess.Popen([*SSH, '-N', '-o', 'ExitOnForwardFailure=yes', '-L', f"127.0.0.1:{port}:{MODEL['url'].split('//')[1]}", *OPTIONS, LAPTOP['ssh']],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        end, ready = time.time() + 20, False
        while not ready:
            with contextlib.suppress(OSError), urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2):
                ready = True
            if not ready and time.time() > end:
                raise SystemExit("The laptop's model does not answer. Is it loaded?")
            time.sleep(0.5)
        yield f'http://127.0.0.1:{port}'
    finally:
        process.kill()


def repeat(names, times, variants):
    with reserved('repeated steps'), tunnel() as address:
        for name in names:
            body = json.loads((RECORDINGS / f'{name}.json').read_text(encoding='utf-8'))
            for label, change in variants:
                written, thought, seconds, ends = [], [], [], set()
                for seed in range(1, times + 1):
                    request = urllib.request.Request(address + '/v1/chat/completions', json.dumps({**body, 'max_tokens': 6000, 'seed': seed, 'cache_prompt': True, **change}).encode(),
                                                     {'Content-Type': 'application/json'})
                    answer = json.load(urllib.request.urlopen(request, timeout=900))
                    choice, timings = answer['choices'][0], answer['timings']
                    written.append(timings['predicted_n'])
                    thought.append(len(choice['message'].get('reasoning_content') or ''))
                    seconds.append(round(timings['predicted_ms'] / 1000))
                    ends.add(choice['finish_reason'])
                say(f'{name} | {label}: writes for {seconds} s, median {statistics.median(seconds):g}; {written} tokens, median {statistics.median(written):g}; '
                    f'thinking {thought} characters, median {statistics.median(thought):g}; ended by {", ".join(sorted(ends))}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='what', required=True)
    one = commands.add_parser('record')
    one.add_argument('scenario')
    one.add_argument('name')
    one.add_argument('--contains', required=True)
    many = commands.add_parser('run')
    many.add_argument('names')
    many.add_argument('--times', type=int, default=4)
    many.add_argument('--vary', action='append', default=[], metavar='LABEL=JSON', help='fields to add to the request; give it twice to compare')
    args = parser.parse_args()
    if args.what == 'record':
        record(args.scenario, args.name, args.contains)
        return
    variants = [(label, json.loads(change)) for label, _, change in (item.partition('=') for item in args.vary or ['usual={}'])]
    repeat(args.names.split(','), args.times, variants)


if __name__ == '__main__':
    main()
