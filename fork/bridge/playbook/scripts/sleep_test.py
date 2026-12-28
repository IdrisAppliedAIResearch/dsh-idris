"""Sleep and wake over the network, for real: through the phone page's own buttons and a chat message.

    python sleep_test.py                 about 15 minutes; somebody should be able to press the laptop's power button
    python sleep_test.py --no-timer      also when Windows did not set the safety timer
    python sleep_test.py --tidy          remove what an interrupted test left on the laptop

What it does: puts the laptop to sleep with the page's button; leaves it alone for a few minutes with the page open and
the chat checking as usual; wakes it with a chat message; keeps watching it while its agent runs; puts it to sleep again
and wakes it with the button.

How to read it: it must stay asleep until the message (the page and the chat may not wake it), the message must be
answered, the only "Sleep Reason" may be "Application API" (the button), and the "Wake Source" must be the network card.
"System Idle" means that Windows put it back to sleep in the middle of its work, see the pitfalls in the playbook.
Measured on 2026-12-27 over Wi-Fi: asleep 20 s after the button, back online 9 s and answered 29 s after the message,
back 13 s after the Wake button.

Only a sleeping laptop can be woken over Wi-Fi. Once shut down, its Wi-Fi card is off too.
"""
import argparse
import contextlib
import time

from common import HERE, ask, conversation, page, presence, press, reserved, run_file, say, workplace


def watch(seconds, until=None):
    """Look as the open page and the chat do, and tell what changes. True as soon as it is what we waited for."""
    shown, start = None, time.time()
    while time.time() - start < seconds:
        now = (page().get('state'), presence())
        if now != shown:
            say('    page: %s, chat: %s' % now)
            shown = now
        if until and until(*now):
            return True
        time.sleep(3)
    return False


def tell(folder, *arguments):
    lines = list(run_file(f'{folder}/sleep.ps1', *arguments))
    for line in lines:
        say('   ', line)
    return lines


def to_sleep():
    say('pressing Sleep')
    press('sleep', 'SLEEP LAPTOP')
    start = time.time()
    if not watch(90, lambda shown, _: shown == 'asleep'):
        raise SystemExit('It did not fall asleep.')
    say(f'asleep after {time.time() - start:.0f} s')


@contextlib.contextmanager
def awake():
    """Nobody may be at it, and then it sleeps already."""
    if not watch(6, lambda shown, _: shown == 'online'):
        say('it is not awake, so the Wake button first')
        press('wake')
        if not watch(120, lambda shown, _: shown == 'online'):
            raise SystemExit('The Wake button did not bring it back. Is it asleep, and not off?')
    yield


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--asleep', type=float, default=4, metavar='MINUTES', help='how long it must stay asleep')
    parser.add_argument('--awake', type=float, default=5, metavar='MINUTES', help='how long it must stay awake afterwards while its agent runs')
    parser.add_argument('--no-timer', action='store_true', help='go on without the safety timer')
    parser.add_argument('--tidy', action='store_true', help='only remove what an interrupted test left behind')
    args = parser.parse_args()
    if args.tidy:
        with workplace(HERE / 'laptop/sleep.ps1') as folder:
            tell(folder, 'disarm')
        return
    began = time.time()
    minutes = lambda: int((time.time() - began) / 60) + 2
    # The folder on the laptop goes last, when it is awake again.
    with reserved('sleep test'), awake(), workplace(HERE / 'laptop/sleep.ps1') as folder, conversation('Sleep test') as chat:
        armed = tell(folder, 'arm', int(args.asleep + args.awake) + 4)     # late enough to cover the second sleep too
        try:
            if 'wake timer set: True' not in armed and not args.no_timer:
                raise SystemExit('Windows did not set the safety timer, so a laptop that ignores the wake signal would stay asleep. '
                                 'If somebody is near it, use --no-timer.')
            to_sleep()
            if watch(args.asleep * 60, lambda shown, _: shown == 'online'):
                say('IT WOKE UP BY ITSELF')
            say('a chat message')
            say('answered after %s s: %s' % ask(chat, '@laptop good morning! what time is it on your clock?', 300))
            say(f'its agent runs, so it must stay awake for {args.awake:g} minutes')
            if watch(args.awake * 60, lambda _, shown: shown != 'online'):
                say('IT WENT AWAY WHILE ITS AGENT WAS RUNNING')
                watch(120, lambda _, shown: shown == 'online')
            tell(folder, 'report', minutes())
            to_sleep()
            time.sleep(45)
            say('pressing Wake')
            press('wake')
            start = time.time()
            if not watch(120, lambda shown, _: shown == 'online'):
                raise SystemExit('The Wake button did not bring it back. Press its power button.')
            say(f'back {time.time() - start:.0f} s after the button')
            tell(folder, 'report', minutes())
        finally:
            try:
                tell(folder, 'disarm')
            except SystemExit:
                say('The laptop does not answer, so the timer is still there. When it is awake: python sleep_test.py --tidy')


if __name__ == '__main__':
    main()
