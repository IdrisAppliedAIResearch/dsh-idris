"""Does the laptop become an ordinary laptop again when the chat is done with it, and come back for the next message?
And does a DSH that the human has started stay on?

    python idle_test.py            about 9 minutes

Nobody may be using the laptop's DSH, because the test restarts it. Close its OpenCode as well (phone page, Laptop): while
that runs, the model rightly stays.

It shortens the idle time to one minute, unloads the model, and sends a message, so that the chat itself starts DSH and
loads the model. Then it waits, looks at what is left, and sends a second message. After that it starts DSH as the human
does, on the phone page, lets a chat use it, and waits again. At the end everything is as it was.

How to read it: after the quiet minute it must say model server False, DSH False, 0 MiB on the GPU, and nothing that keeps
the laptop awake. The one started on the phone page must still be there. All messages must be answered. Measured on 2026-12-28: 30 s for the first answer with
no model loaded, stopped 65 s after it, 37 s for the second answer, and 56 s when the laptop had fallen asleep in between.
"""
import argparse
import contextlib
import time

from common import AGENT, ask, conversation, laptop, model_unloaded, page, presence, press, reserved, say

LOOK = f"""'model server: ' + [bool](Get-Process llama-server -ErrorAction SilentlyContinue) +
', DSH: ' + [bool](Get-NetTCPConnection -LocalPort {AGENT['port']} -State Listen -ErrorAction SilentlyContinue) +
', GPU: ' + (nvidia-smi --query-gpu=memory.used --format=csv,noheader) +
', keeps it awake: ' + @(powercfg /requests | Select-String 'agent service').Count"""


def idle_minutes(value):
    """Change the idle time in the installed settings and return the old one."""
    return laptop(f"""$file='{AGENT['settings']}'; $text=[IO.File]::ReadAllText($file); $rule='(?m)(?<=^\\s+minutes: )\\d+'
if ([regex]::Matches($text, $rule).Count -ne 1) {{ throw 'expected exactly one idle time in the settings' }}
[regex]::Match($text, $rule).Value; [IO.File]::WriteAllText($file, [regex]::Replace($text, $rule, '{value}'))""")


@contextlib.contextmanager
def short_idle_time():
    """One minute instead of the usual time. The agent reads it when it starts."""
    usual = idle_minutes(1)
    try:
        laptop(f"& {AGENT['stop']} | Out-Null; & {AGENT['start']} | Out-Null")
        yield
    finally:
        idle_minutes(usual)
        laptop(f"& {AGENT['stop']} | Out-Null")
        say(f'the idle time is back at {usual} minutes; DSH starts again with the next message')


def quiet_time(limit):
    """Wait until the laptop is gone from the chat, but not longer than this. Returns the seconds."""
    start = time.time()
    while presence() == 'online' and time.time() - start < limit:
        time.sleep(2)
    return time.time() - start


def until_page(running, limit=90):
    """Wait until the phone page shows the laptop's DSH as running, or as stopped."""
    start = time.time()
    while page().get('dsh') is not running:
        if time.time() - start > limit:
            raise SystemExit(f'the phone page does not show DSH as {"running" if running else "stopped"}: {page().get("dsh")}')
        time.sleep(2)


def by_hand():
    press('dsh_start')
    until_page(True)
    time.sleep(3)


def stays(made, text):
    say('answered after %s s: %s' % ask(made, text))
    waited = quiet_time(150)
    say(f'{waited:.0f} s later the chat shows the laptop as "{presence()}":', laptop(LOOK))


def main():
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    with reserved('idle test'), model_unloaded(), short_idle_time(), conversation('Idle test') as chat:
        say('before:', laptop(LOOK))
        say('first message, no model is loaded')
        say('answered after %s s: %s' % ask(chat, '@laptop say hi in one word'))
        waited = quiet_time(180)
        say(f'the chat shows the laptop as "{presence()}", {waited:.0f} s after the answer')
        time.sleep(4)
        say('after a quiet minute:', laptop(LOOK))
        say('second message, everything is off')
        say('answered after %s s: %s' % ask(chat, '@laptop and what did you just say?'))
        say('now DSH is started on the phone page, although it already runs for the chat')
        by_hand()
        stays(chat, '@laptop say hi once more')
        say('stopped, and started again on the phone page')
        press('dsh_stop', 'STOP LAPTOP DSH')
        until_page(False)
        by_hand()
        stays(chat, '@laptop and a last time')


if __name__ == '__main__':
    main()
