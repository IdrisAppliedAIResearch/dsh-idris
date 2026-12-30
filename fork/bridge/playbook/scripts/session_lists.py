"""Finds sessions that DSH hides from its list although something is in them.

DSH shows the list from what it saved about each session (storages/session_projcache). If it can no longer save that,
nobody notices until DSH restarts, and then every session since then is missing from the list. It has happened once, for
days: one value in the context meter was `undefined`, and DSH saves plain JSON only.

The sessions themselves are never touched. Opening one, for example through the search, brings it back into the list.
check_all.py runs this on both PCs.
"""
import glob
import json
import os
import time

home = os.environ.get('DSH_HOME') or os.path.expanduser('~/.dsh')
for log in glob.glob(os.path.join(home, 'sessions', '*', '*', 'session*.zstd')):
    session = os.path.basename(os.path.dirname(log))
    saved = os.path.join(home, 'storages', 'session_projcache', 'sessions', session + '.json')
    if os.path.getsize(log) < 3000 or time.time() - os.path.getmtime(log) < 120 or not os.path.exists(saved):
        continue
    with open(saved, encoding='utf-8') as file:
        row = json.load(file)['record']['rows'].get('sessionListMetadata') or {}
    if (row.get('val') or {}).get('blank') is True:
        print(session)
