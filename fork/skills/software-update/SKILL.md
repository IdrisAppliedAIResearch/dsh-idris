---
name: software-update
description: Use when asked to check a new release of installed software, decide whether to upgrade, or carry out the upgrade.
---

# Software Update

## Workflow

1. **Triage the release.** Fetch the exact release page/notes with `web_fetch`. Summarize only what
   affects this machine (GPU arch, OS, drivers, current config). Note version, publish date, and
   which release asset matches the hardware (e.g. CUDA 13 sm_120 zip for a card of that generation; the zip may
   be binaries-only — the working install may also need the tag's source tree for its
   Python/service layer).

2. **Map the live install before touching anything.** Find the running processes' executable
   paths (`Get-CimInstance Win32_Process`), every config file that hardcodes the old version (grep
   the old version string across the control tree), and the start/stop/ownership scripts. Never
   assume the layout — read it.

3. **Decide.** Recommend the upgrade when the changelog touches the config actually in use, or
   when it fixes a regression present in the running version. State uncertainty honestly.

4. **Baseline first if an A/B is requested.** Write a deterministic bench script: fixed prompts
   (seeded generator), temperature 0, same inputs for both arms, warmup call, >=2 reps, results
   as JSON files, and engine-measured timings (response `timings` or engine-log lines) not just
   client wall time. Run it against the live old version before any change.

5. **Stage side-by-side; never overwrite a running install.** Download to Temp, record SHA-256 of
   archive and binaries, build a new versioned runtime dir from the release + the old tree's
   machine-local artifacts: shared CUDA/runtime libs, generated data files (expert profiles,
   vocab), local assets (e.g. `warm-4096.png`) — anything not inside the release zip. Write a
   provenance JSON in the new runtime with all hashes.

6. **Back up, then repoint.** Copy every config file that will change into
   `backups\<yyyymmdd>-pre-<name>-v<old>`. Edit all references to the new version, then grep again
   to prove zero old-version references remain in live files. Regenerate derived files (e.g.
   `llama-swap.yaml`) from their source rather than trusting manual edits. Pre-flight:
   syntax-check and import-test the new tree's modules while the old backend is still up.

7. **Restart via a detached watchdog when the agent itself runs on this backend.** Start a hidden
   PowerShell script that: stops the service via the stack's own stop script, clears orphans
   (log their PIDs/cmdlines first), starts the new version, health-polls the gateway with a
   deadline, verifies the running process path and version log line match the new version, runs
   the post-benchmark to a file, and appends every step to a restart log. The main session then
   polls that log file; a brief outage of the agent's own inference is expected and agreed with
   the user.

8. **Compare honestly and write a receipt.** Create `<name>-update-<date>.json`: source URL, all
   SHA-256s, changed files, restart evidence (engine path, version log line, cold-start seconds),
   A/B numbers, limitations, rollback steps. Interpret deltas carefully: on
   streaming/paging MoE backends run-to-run cache-state variance often exceeds the version delta
   (compare same-arms' repeated runs before crediting the upgrade); check both sessions'
   allocation log lines (expert cache slots, VRAM free) match before blaming/crediting the
   version; output-bit differences can come from resident/streamed expert mix, not the release.

9. **Clean up in the same session, after the new version is proven live.** List superseded items
   with sizes. Before deleting an old runtime, verify zero references: live configs, boot
   scripts, scheduled-task DBs, running processes — and confirm the active runtime is
   self-contained (does not borrow libs from the old one). Policy: keep
   EXACTLY ONE prior fallback pair — the previous runtime plus the config backup that points at
   it — and delete everything older: earlier runtimes, orphaned config backups (one whose matching
   runtime is already gone), and the update's Temp staging downloads (hashes are preserved in
   provenance/receipts). Keep bench/receipt artifacts permanently. State each deletion's exact
   target; when the user's harness has removal approvals, each deletion goes through one; when
   approvals are disabled, proceed but list every path in the final message.

## This machine's stack

- **Model inference** — `__HOME__\llm-control`: `runtimes\<name>-v<ver>\`; launch config
  `strata-next.json`; profiles `model-profiles.ps1` / `strata-profile.ps1` / `ninfer-profile.ps1`;
  gateway :8000 → `handoff-router.py` → `llama-swap` → `serve-strata.py` → `strata.exe`
  (flash-next only; 27B is NInfer). Start/stop via `start-model.ps1` / `stop-model.ps1` /
  `restart-model.ps1` (ownership in `state\model-owner.json`), or Desktop Controls → Model card.
  Engine log `logs\strata-next.engine.log` is append-only — read the LAST session block. Health:
  `GET :8000/upstream/<model>/health`.
- **DSH (DeepSeek Harness)** — npm global package
  `__HOME__\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh`, customised in place: parts of
  the web UI, sessions that can be deleted and rewound, and our plugins in its
  `node_modules\@idris`, the deletion guard among them. **NEVER run a bare
  `npm install -g @deepseek-ai/dsh@<version>`: npm replaces the folder and silently deletes all of
  that.** The way to a new version: copy the whole folder aside, then rebase our source and release
  it, see "A new upstream release" at https://github.com/IdrisAppliedAIResearch/dsh-idris.
  After ANY DSH update, re-run
  `powershell -NoProfile -ExecutionPolicy Bypass -File __HOME__\llm-control\dsh-mobile-lock.ps1`
  (it restores the phone viewport lock + mobile rail into the fresh `dsh-web-frontend/dist`, and
  copies the rail enhancer; no server restart needed — the web UI is served from disk per
  request). The DSH web server (port 3081) runs in-process with its agent runtime: stopping it
  (Desktop Controls → DSH card, or the port-3081 listener) interrupts in-flight DSH turns; saved
  sessions resume from the DSH UI. Launcher: `__HOME__\llm-control\serve-dsh-web.ps1`.
  Its launch token is printed to the `logs\dsh-web-*.out.log` file.
- **After every update of DSH or OpenCode**, before you call it done:
  1. If the owner lock is installed (`%LOCALAPPDATA%\owner-lock`), in the folder of its project:
     `node install\guards.mjs apply`, restart what it names, then `node install\guards.mjs check` must
     say "has it" for every part. Otherwise a deletion no longer needs the owner's Face ID, and
     nothing shows it. If it says "CANNOT get it", stop and tell the owner.
  2. `curl.exe http://127.0.0.1:9230/json/version` must fail. DSH's debugger there runs code for every
     program on the PC, past the sandbox and the guard. It is off in `~/.dsh/profiles/web`.
  3. The chat plugin still fits, in the folder of dsh-idris:
     `node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.installed.json --noEmit`
  4. `python __HOME__\llm-control\laptop\sync-laptop.py apply` gives the laptop the same state.
  5. `python __HOME__\agent-channel\playbook\scripts\check_all.py` must end with "Everything works."
- **Desktop Controls / phone UI** — `__HOME__\llm-control` (`phone-control.py`, port 4098);
  see the update-desktop-ui skill for its edit/deploy workflow.

## Rules

- No deletions without explicit per-item approval (or, when approvals are disabled, explicit
  target lists in the final message); never bundle a removal into the upgrade.
- Never edit live configs before the backup step.
- Success is proven by: process path on new version + version line in engine log + healthy
  gateway + post-bench written — not by the download succeeding.
- Report noise and unverifiable claims as such; keep receipts and notes on disk.
