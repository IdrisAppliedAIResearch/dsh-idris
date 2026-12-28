"""Runs on the laptop, against one model server: python measure.py <address> text | fill | <picture> <picture> ...

Prints one line of JSON per measurement. context.py and pictures.py on the desktop start it and explain the numbers.
"""
import base64
import json
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ADDRESS = sys.argv[1]
WORDS = ''.join(f'item{number % 97} ' for number in range(5200))      # about 10,000 tokens of nothing in particular
QUESTION = 'What does this picture show? Two short sentences.'


def post(path, body):
    request = urllib.request.Request(ADDRESS + path, json.dumps(body).encode(), {'Content-Type': 'application/json'})
    return json.load(urllib.request.urlopen(request, timeout=900))


def run(*command):
    return subprocess.run(command, capture_output=True, text=True).stdout


def memory():
    """What the server holds on the GPU, and what Windows keeps for it outside. The second number growing is the spill."""
    port = ADDRESS.rsplit(':', 1)[1]
    script = (f"$id=(Get-NetTCPConnection -LocalPort {port} -State Listen)[0].OwningProcess; "
              "$c=(Get-Counter \"\\GPU Process Memory(pid_${id}_*)\\Shared Usage\" -ErrorAction SilentlyContinue).CounterSamples | Measure-Object CookedValue -Sum; "
              "'{0:F0}' -f ($c.Sum/1MB); '{0:F1}' -f ((Get-Process -Id $id).WorkingSet64/1GB); '{0:F1}' -f ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB)")
    outside, process, free = re.findall(r'\d+(?:\.\d+)?', run('powershell', '-NoProfile', '-Command', script)) or (0, 0, 0)
    gpu, total = re.findall(r'\d+', run('nvidia-smi', '--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'))[:2]
    return {'gpu': int(gpu), 'gpu_total': int(total), 'outside': int(outside), 'process_gb': float(process), 'free_gb': float(free)}


def show(kind, **values):
    print(json.dumps({'kind': kind, **values}), flush=True)


def text():
    before = memory()
    timings = post('/completion', {'prompt': WORDS, 'n_predict': 64, 'cache_prompt': False})['timings']
    after = memory()
    show('text', reads=round(timings['prompt_per_second']), writes=round(timings['predicted_per_second'], 1), tokens=timings['prompt_n'],
         outside_before=before['outside'], **after)


def fill():
    """Reads on until the context is full. What a model does with a long chat only shows when the chat is long."""
    size = json.load(urllib.request.urlopen(ADDRESS + '/props', timeout=30))['default_generation_settings']['n_ctx']
    said, position = '', 0
    while position < size - 12000:
        said += ''.join(f'part{position % 89} item{number % 97} ' for number in range(2600))
        timings = post('/completion', {'prompt': said, 'n_predict': 1, 'cache_prompt': True})['timings']
        position += timings['prompt_n']
        show('fill', size=size, position=position, reads=round(timings['prompt_per_second']), tokens=timings['prompt_n'], **memory())


try:
    urllib.request.urlopen(ADDRESS + '/health', timeout=10).close()
except OSError:
    raise SystemExit('No model answers at ' + ADDRESS + '. Load one first.')
if sys.argv[2:] == ['text']:
    text()
elif sys.argv[2:] == ['fill']:
    fill()
else:
    text()
    for name in sys.argv[2:]:
        file = Path(__file__).with_name(name)
        kind = 'png' if file.suffix == '.png' else 'jpeg'
        picture = {'type': 'image_url', 'image_url': {'url': f'data:image/{kind};base64,{base64.b64encode(file.read_bytes()).decode()}'}}
        start = time.time()
        answer = post('/v1/chat/completions', {'messages': [{'role': 'user', 'content': [picture, {'type': 'text', 'text': QUESTION}]}], 'max_tokens': 1500})
        timings, said = answer['timings'], answer['choices'][0]['message'].get('content') or ''
        show('picture', name=name, seconds=round(time.time() - start), looking=round(timings['prompt_ms'] / 1000, 1), tokens=timings['prompt_n'], said=said.strip()[:300])
    text()
