"""Does the laptop become an ordinary laptop again when the chat is done with it, and come back for the next message?

    python idle_test.py            about 6 minutes

Close the laptop's own DSH and OpenCode first (phone page, Laptop). While one of them runs, the model rightly stays.

It shortens the agent's idle time to one minute, unloads the model, and sends a message, so that the chat itself loads
the model. Then it waits, looks at what is left, sends a second message, and puts everything back as it was.

How to read it: after the quiet minute it must say model server False, chat agent False, 0 MiB on the GPU, and nothing
that keeps the laptop awake. Both messages must be answered. Measured on 2026-12-28: 30 s for the first answer with
no model loaded, stopped 65 s after it, 37 s for the second answer, and 56 s when the laptop had fallen asleep in between.
"""
import argparse
import contextlib
import time

from common import AGENT, ask, conversation, laptop, model_unloaded, presence, reserved, say

LOOK = f"""'model server: ' + [bool](Get-Process llama-server -ErrorAction SilentlyContinue) +
', chat agent: ' + [bool](Get-NetTCPConnection -LocalPort {AGENT['port']} -State Listen -ErrorAction SilentlyContinue) +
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
        say(f'the idle time is back at {usual} minutes; the agent starts again with the next message')


def main():
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    with reserved('idle test'), model_unloaded(), short_idle_time(), conversation('Idle test') as chat:
        say('before:', laptop(LOOK))
        say('first message, no model is loaded')
        say('answered after %s s: %s' % ask(chat, '@laptop say hi in one word'))
        start = time.time()
        while presence() == 'online' and time.time() - start < 180:
            time.sleep(2)
        say(f'the chat shows the laptop as "{presence()}", {time.time() - start:.0f} s after the answer')
        time.sleep(4)
        say('after a quiet minute:', laptop(LOOK))
        say('second message, everything is off')
        say('answered after %s s: %s' % ask(chat, '@laptop and what did you just say?'))


if __name__ == '__main__':
    main()
