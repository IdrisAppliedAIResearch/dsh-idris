"""Finds the largest context that stays entirely in GPU memory, and shows how fast the model reads and writes.

    python context.py now                        the model that is running, nothing is changed
    python context.py try 217088 218112 219136   loads the model once with each size (about 40 s each)
    python context.py find 163840 245760         searches between two sizes, in steps of 1,024 (about 8 minutes)
    python context.py fill 218112                loads that size and reads until it is full (about 6 minutes)

Why: one step too much and Windows moves part of the model into system memory. Nothing fails, and an idle model looks
fine, but reading gets several times slower. It only shows while the model reads something long, so every size reads
10,000 tokens here.

How to read it: "outside" is what Windows keeps outside the GPU. A small constant amount is normal. "SPILLS" means it
grew while reading. Measured on a 12 GB card on 2026-12-27: 218,112 tokens read at 1,312 tokens/s with 346 MB outside
before and after; 219,136 grew from 348 to 368 MB; 245,760 read at 320 tokens/s.

"fill" is the proof for long chats. The speed sinks slowly while the context fills up, on that card from 1,430 tokens/s
at the beginning to 740 at 208,000 tokens. A sudden drop would mean that a part lies outside after all.

Enter the largest size without a spill wherever the size is written (see the playbook, step 4) and measure once more
with "now". Every size uses the settings of the model's Strata profile (or its scheduled task); only context and port differ.

--profile measures another model than the usual one, --cache another format of the cache, for example q8_0.
"""
import argparse
import json

from common import HERE, LAPTOP, MODEL, laptop, model_unloaded, reserved, run_file, say, source, workplace

SPILL_MB = 8        # growth while reading; without a spill the number did not move at all


def measure(folder, size=None, more=()):
    """One size in a server of its own, or the running model."""
    if size is None:
        lines = laptop(f"& '{LAPTOP['python']}' '{folder}/measure.py' {MODEL['url']} text", 300).splitlines()
    else:
        # To the last line, because the laptop stops the server after the measurement.
        lines = list(run_file(f'{folder}/server.ps1', *source(), '-Port', MODEL['testPort'], '-Context', size,
                              '-Python', LAPTOP['python'], '-Measure', 'text', *more))
    result = next(json.loads(line) for line in lines if line.startswith('{'))
    spills = result['outside'] - result['outside_before'] > SPILL_MB
    say(f"{size or 'running model':>13}: GPU {result['gpu']:,} of {result['gpu_total']:,} MB, outside {result['outside_before']} -> {result['outside']} MB, "
        f"reads {result['reads']:,} tokens/s, writes {result['writes']} tokens/s{'  SPILLS' if spills else ''}")
    return not spills


def fill(folder, size, more=()):
    """One size, read to the end."""
    for line in run_file(f'{folder}/server.ps1', *source(), '-Port', MODEL['testPort'], '-Context', size,
                         '-Python', LAPTOP['python'], '-Measure', 'fill', *more):
        if not line.startswith('{'):
            say(line)
        else:
            step = json.loads(line)
            say(f"{step['position']:>13,} tokens read: {step['reads']:,} tokens/s, writes {step['writes']} tokens/s, GPU {step['gpu']:,} MB, outside {step['outside']} MB")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('what', choices=['now', 'try', 'find', 'fill'])
    parser.add_argument('size', type=int, nargs='*')
    parser.add_argument('--profile', help="another Strata profile than the usual model's")
    parser.add_argument('--cache', help='another format of the cache, Strata only')
    args = parser.parse_args()
    if args.profile:
        MODEL['profile'] = args.profile
    more = ['-Cache', args.cache] if args.cache else []
    if (args.what == 'try' and not args.size) or (args.what == 'find' and len(args.size) != 2):
        parser.error('try needs sizes, find needs a size that fits and one that is too large')
    if args.what == 'fill' and len(args.size) != 1:
        parser.error('fill needs one size')
    with reserved('context measurement'), workplace(HERE / 'laptop/server.ps1', HERE / 'laptop/measure.py') as folder:
        if args.what == 'now':
            measure(folder)
            return
        with model_unloaded():
            if args.what == 'fill':
                fill(folder, args.size[0], more)
                return
            if args.what == 'try':
                for size in args.size:
                    measure(folder, size, more)
                return
            fits, spills = args.size
            if not measure(folder, fits, more):
                raise SystemExit('Even the smaller size spills. Start lower.')
            if measure(folder, spills, more):
                raise SystemExit('Even the larger size fits. Start higher.')
            while spills - fits > 1024:
                middle = (fits + spills) // 2 // 1024 * 1024
                fits, spills = (middle, spills) if measure(folder, middle, more) else (fits, middle)
            say(f'Largest size that stays on the GPU: {fits}')


if __name__ == '__main__':
    main()
