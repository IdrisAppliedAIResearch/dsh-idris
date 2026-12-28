"""Can the model see, how long does a picture take, and is text still as fast afterwards?

    python pictures.py                                     the model that is running, nothing is changed
    python pictures.py --add "--mmproj <file> --no-mmproj-offload"
                                                           try an image tower before it becomes permanent
    python pictures.py --engine <llama-server.exe> --add "..."
                                                           the same with another build of the engine

Shows three pictures from the test bench (a drawn room, a plant with yellow leaves, a receipt), the plant once more in
the size of a phone photo, and measures text before and after. With --add or --engine the model is unloaded, tried in a
server of its own with all its usual settings, and loaded again.

How to read it: the sentences must describe the pictures (the receipt's total is 20.00). "GPU" must not grow, and text
must read as fast after the pictures as before. Measured on 2026-12-27: a tower in system memory looked for 18 to 30 s
per picture, whatever its size, because the engine caps the tokens; a tower on the GPU for about 2 s.

"unknown projector type" in the error means that the engine is older than the support for this tower.
"""
import argparse
import json
import tempfile
from pathlib import Path

from common import BENCH, HERE, LAPTOP, MODEL, laptop, model_unloaded, reserved, run_file, say, workplace


def explain(lines):
    for line in lines:
        if not line.startswith('{'):
            say(line)
            continue
        result = json.loads(line)
        if result['kind'] == 'text':
            say(f"text: GPU {result['gpu']:,} of {result['gpu_total']:,} MB, outside {result['outside']} MB, process {result['process_gb']} GB, "
                f"free memory {result['free_gb']} GB, reads {result['reads']:,} tokens/s, writes {result['writes']} tokens/s")
        else:
            say(f"{result['name']}: {result['seconds']} s, of which {result['looking']} s looking ({result['tokens']} tokens): {result['said']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--add', default='', help='options to add to the model server')
    parser.add_argument('--engine', default='', help='another llama-server.exe on the laptop')
    args = parser.parse_args()
    from PIL import Image                               # only this test needs it: pip install pillow
    with tempfile.TemporaryDirectory() as temporary:
        photo = Path(temporary) / 'phone-photo.jpg'     # the size of a phone's photo; the content does not matter
        Image.open(BENCH / 'plant.png').convert('RGB').resize((4032, 3024)).save(photo, quality=85)
        pictures = [BENCH / 'room.png', BENCH / 'plant.png', BENCH / 'receipt.png', photo]
        names = ' '.join(picture.name for picture in pictures)
        with reserved('picture test'), workplace(HERE / 'laptop/server.ps1', HERE / 'laptop/measure.py', *pictures) as folder:
            if args.add or args.engine:
                with model_unloaded():
                    explain(run_file(f'{folder}/server.ps1', '-Task', MODEL['task'], '-Port', MODEL['testPort'], '-Python', LAPTOP['python'], '-Measure', names,
                                     *(['-Engine', args.engine] if args.engine else []), *(['-Add', args.add] if args.add else [])))
            else:
                explain(laptop(f"& '{LAPTOP['python']}' '{folder}/measure.py' {MODEL['url']} {names}", 900).splitlines())


if __name__ == '__main__':
    main()
