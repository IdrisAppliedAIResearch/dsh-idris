"""Searches a git repository, with its whole history, or a plain folder for the real private values of this machine.

    python leakscan.py <repository or folder> ...            --skip settings.json for files that stay private

It collects the values where they really are: git's name and address, the network's machines, addresses and users from
Tailscale, network cards and neighbours, and the words and token files listed under "private" in settings.json. On top
it looks for the usual shapes: keys, private addresses, mail addresses, home folders.

How to read it: it prints the kind, the number and the file, never a value. CLEAN ends with 0, anything else with 1.
A hit is a place to look at, not a verdict; the public name of the project's own account is a hit too. A repository is
only clean if its history is: a value removed in a later commit is still found, and needs a fresh history.
Use it together with a secret scanner such as gitleaks. This one knows your values, the other one knows key formats.
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

from common import SETTINGS

SHAPES = {
    'key': rb'ghp_\w|gho_\w|github[_]pat_|sk-[A-Za-z0-9]{16}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|xox[abp]-|tske[y]-',
    'private address': rb'\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)\b',
    'mail address': rb'[\w.+-]+@(?!example\.)[\w-]+\.[a-z]{2,}',
    'home folder': rb'(?i)c:[\\/]+users[\\/]+(?!me\b|you\b|name\b|user\b|<|%|\$|\{|\.\.\.)[\w.-]+',
}
HARMLESS = re.compile(rb'noreply|@types')


def run(*command):
    return subprocess.run(command, capture_output=True).stdout.decode('utf-8', 'replace')


def private_values():
    values = {}

    def add(kind, *found):
        values.setdefault(kind, set()).update(value.strip().lower() for value in found if value and len(value.strip()) >= 4)

    mail = run('git', 'config', '--global', 'user.email').strip()
    add('mail', mail)
    network = json.loads(run('tailscale', 'status', '--json') or '{}')
    for machine in [network.get('Self') or {}, *(network.get('Peer') or {}).values()]:
        add('machine', machine.get('HostName'), (machine.get('DNSName') or '').strip('.'), *(machine.get('TailscaleIPs') or []))
    add('network', network.get('MagicDNSSuffix'), (network.get('MagicDNSSuffix') or '').split('.')[0])
    for user in (network.get('User') or {}).values():
        add('person', user.get('DisplayName'), user.get('LoginName'))
    cards = run('powershell', '-NoProfile', '-Command', 'Get-NetAdapter | ForEach-Object MacAddress; Get-NetNeighbor -AddressFamily IPv4 | ForEach-Object LinkLayerAddress; '
                'Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object IPAddress; (Get-NetConnectionProfile).Name')
    for line in map(str.strip, cards.splitlines()):
        if re.fullmatch(r'(?:[0-9A-F]{2}-){5}[0-9A-F]{2}', line) and line not in ('00-00-00-00-00-00', 'FF-FF-FF-FF-FF-FF') and not line.startswith('01-00-5E'):
            add('network card', line, line.replace('-', ':'))
        elif re.fullmatch(r'\d+(?:\.\d+){3}', line):
            add('address', *([] if line == '127.0.0.1' else [line]))
        elif not re.fullmatch(r'[0-9A-F-]*', line) and line.lower() not in ('tailscale', 'network', 'unidentified network'):
            add('network', line)
    add('private word', *SETTINGS['private']['words'], Path.home().name)
    for name in SETTINGS['private']['files']:
        file = Path(name).expanduser()
        if not file.exists():
            print('not there, so nothing from it is looked for:', name)
        else:
            text = file.read_text(encoding='utf-8', errors='replace')
            add('secret', *([text] if len(text.split()) == 1 else [word for word in re.findall(r'[\w-]{20,}', text) if re.search(r'\d', word) and re.search(r'[A-Za-z]', word)]))
    return values


def pieces(place, skip):
    """Every file of a folder, or every object of a repository's history."""
    if not (place / '.git').exists():
        for file in sorted(place.rglob('*')):
            if file.is_file() and file.name not in skip and not {'.git', 'node_modules', '__pycache__', *skip} & set(file.relative_to(place).parts):
                yield file.relative_to(place).as_posix(), file.relative_to(place).as_posix().encode() + b'\n' + file.read_bytes()
        return
    names = dict(line.partition(' ')[::2] for line in run('git', '-C', str(place), 'rev-list', '--objects', '--all').splitlines())
    reader = subprocess.Popen(['git', '-C', str(place), 'cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    for number, name in names.items():
        reader.stdin.write(number.encode() + b'\n')
        reader.stdin.flush()
        _, kind, size = reader.stdout.readline().split()
        data = reader.stdout.read(int(size))
        reader.stdout.read(1)
        if kind == b'tree':
            data = b'\n'.join(re.findall(rb'\d+ ([^\0]+)\0', data))
        yield name or kind.decode(), data
    reader.stdin.close()
    reader.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('place', nargs='+', type=Path)
    parser.add_argument('--skip', nargs='*', default=[], help='names of files or folders to leave out of a plain folder')
    args = parser.parse_args()
    values = private_values()
    print('looking for', ', '.join(f'{len(found)} x {kind}' for kind, found in values.items()))
    rules = [(kind, re.compile(b'|'.join(rb'(?<![a-z0-9])' + re.escape(value.encode()) + rb'(?![a-z0-9])' for value in sorted(found, key=len, reverse=True)))) for kind, found in values.items() if found]
    shapes = [(kind, re.compile(shape)) for kind, shape in SHAPES.items()]
    dirty = False
    for place in args.place:
        hits, count = {}, 0
        for name, data in pieces(place, set(args.skip)):
            count += 1
            lower = data.lower()
            for kind, rule in rules:
                if found := len(rule.findall(lower)):
                    hits[kind, name] = hits.get((kind, name), 0) + found
            for kind, rule in shapes:
                if found := len([hit for hit in rule.findall(data) if not HARMLESS.search(hit)]):
                    hits[kind, name] = hits.get((kind, name), 0) + found
        print(f'{place.resolve().name}: {count} pieces, ' + ('CLEAN' if not hits else f'{len(hits)} places to look at'))
        for (kind, name), found in sorted(hits.items()):
            print(f'   {kind:16} {found:4}  {name}')
        dirty |= bool(hits)
    sys.exit(dirty)


if __name__ == '__main__':
    main()
