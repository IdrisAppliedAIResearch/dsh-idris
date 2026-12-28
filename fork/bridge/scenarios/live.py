"""Follow the scenario that is running now: python live.py [seconds]"""
import json, sys, time
from pathlib import Path
import bench
sys.stdout.reconfigure(encoding="utf-8")
registry = json.loads((bench.HERE.parent / "harness-data/conversations.json").read_text(encoding="utf-8"))
chats = bench.api("GET", "/api/conversations")["conversations"]
chat = next(c for c in registry if c["id"] == chats[0]["id"])
folder = Path(bench.os.environ["TEMP"])
rows = bench.timeline(bench.local_events(chat["sessionId"]), "desktop") + bench.timeline(bench.laptop_events(chat["peerSessionId"], folder), "laptop")
(folder / "laptop.zstd").unlink(missing_ok=True)
rows.sort(key=lambda r: r[0]); start = rows[0][0]; width = int(sys.argv[1]) if len(sys.argv) > 1 else 300
print(chats[0]["title"], "| now", round(time.time() - start / 1000), "s")
for at, who, what, text in rows:
    size = width * 3 if what == "SAYS" else width if what.startswith(("TOOL laptop_send", "ERROR", "IN<")) else width // 2
    print(f"{(at - start) / 1000:7.1f} {who[:3]} {what}: {text.strip()[:size]!r}")
