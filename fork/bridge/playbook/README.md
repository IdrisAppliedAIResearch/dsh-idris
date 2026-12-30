# Bringing a device on board

How a laptop became a second computer for the agents on a desktop: what was built, in which order, how it was tested, and what went wrong. It is for an agent that does this again, with this laptop or another device.

Everything was done and measured on 27 and 28 December 2026, on Windows 11 and a laptop with 12 GB of GPU memory.

| Word | Meaning |
| --- | --- |
| desktop | The PC in charge. [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) runs there. |
| laptop | The new device |
| `<user>` | The Windows user. Several scripts expect the same name, and so the same home folder, on both. |
| `~\agent-channel` | The folder above this one. In the public project: `fork/bridge`. |
| `~\llm-control` | The phone page. In public: `app` in [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls). |

## 1. What you end up with

```text
 phone, browser ──Tailscale──▶ DESKTOP                                LAPTOP
                               DSH :3081                              DSH, on the phone at :8445
                               └ chat plugin :4100 ───SSH tunnel────▶ └ the same plugin :4101
                                 └ chat app :8446/group/                └ llama-swap :8000, one model at a time
                               phone page :4098 ─────────SSH────────▶ phone-services.ps1: model, sleep,
                                                                      DSH and OpenCode :8443
```

| Part | Started by | Ends |
| --- | --- | --- |
| Chat plugin and chat app | The desktop's DSH | With it |
| The laptop's DSH, with its end of the chat: task `PhoneDsh`, or `PhoneDshDesktop` when somebody is signed in | The desktop, over SSH, when a chat needs it (`bridge-up.ps1`), or the human on the phone page | After 30 minutes without work if a chat has started it, or on the phone page |
| Its models: llama-swap, started by `bin\switch-local-model.ps1` | A chat if none is loaded, or the phone page | With DSH, if a chat loaded it, or the phone page |
| OpenCode on the laptop: task `PhoneOpenCode` | The phone page | The phone page |

None of these tasks has a trigger. After a restart it is an ordinary laptop that answers SSH.

How a message travels:

1. You write in the chat app, or the desktop's agent calls `laptop_send`. The plugin stores the message.
2. Every 2 seconds the desktop exchanges news with the laptop. If the laptop does not answer and there is work, the desktop sends a wake packet, opens the tunnel and starts the laptop's agent.
3. The laptop's plugin starts a model if none is loaded, and gives the message to its agent. A working agent gets it at its next step.
4. Every finished answer goes back the same way and appears in the chat, with the files it names.

The laptop never connects to the desktop and cannot run anything there. No task runs twice: one that was cut off is reported as interrupted. What happens in every other situation is in [HARNESS-BRIDGE.md](../HARNESS-BRIDGE.md).

## 2. Ask the human first

Ask these together, before step 1. Each answer changed the work.

| Question | The answer here |
| --- | --- |
| What may start by itself on the laptop? | Nothing. It is an ordinary laptop until somebody needs it. |
| What may its agent do? | As published, everything. Then everybody who can write in the chat can act on the laptop, so the chat must stay in a private network. Step 8 says where to change this. |
| Full power while plugged in? | Yes. Battery settings were not touched. |
| May it sleep, and who may wake it? | It sleeps as Windows wants. The chat and the phone page wake it. |
| Which model, and how much thinking? | Thinking level, temperature and sampling belong to the human. They stay, even if a measurement says that less would be faster. |
| What may use the GPU? | Only the model, with the largest context that fits. Voice input runs on the CPU. |
| The same DSH and OpenCode as on the desktop? | Yes, a copy. Chats, sign-ins, models and `AGENTS.md` stay each machine's own. |
| What may be removed or repaired? | What the agent made itself. For the rest it asked each time, for example before repairing the permissions of the home folder. |
| May the look of an app change? | No. New functions go into the look the human knows. |
| What becomes public, and under which license? | Separate projects, AGPL-3.0 or a commercial license, and only after a clean audit. |

## 3. Steps

One step, its check, then the next. Commands run on the desktop, in the folder of this file, unless they say otherwise.

Copy [settings.example.json](settings.example.json) to `settings.json` and fill it in first; git ignores it. `start` and `stop` in it are PowerShell, so put quotes around a path with spaces. The scripts are in [scripts](scripts), and `--help` explains each one.

The same addresses also stand in the project itself. In public they come from `fork/settings.json` and `app/phone-settings.json`; in the live folders they are at the top of `desktop-bridge.yml`, `deploy_bridge.py`, `laptop\agent-tools\deploy.py`, `scenarios\bench.py`, and in `~\llm-control` of `phone-laptop.py`, `laptop\deploy-laptop.ps1` and `laptop\sync-laptop.py`.

### Step 1: reach it

SSH with a key was already there. The usual way, not run here: install the Windows feature *OpenSSH Server*, set the service `sshd` to automatic, and put the desktop's public key into `C:\ProgramData\ssh\administrators_authorized_keys`, which only Administrators and SYSTEM may access. Then, on the laptop:

```powershell
& 'C:\Program Files\Tailscale\tailscale.exe' set --unattended=true    # reachable while nobody is signed in
```

- **Check:** restart the laptop and do not sign in. `ssh -i <key> <user>@<Tailscale address> whoami` answers, and `tailscale debug prefs` there says `"ForceDaemon": true`.
- **Can go wrong:** two PCs with the same Windows name. The short name then leads to whichever one asks. Use Tailscale's full names or addresses.

### Step 2: look, save, and stop what starts by itself

On the laptop, over SSH (an administrator's session is elevated there):

```powershell
Get-ScheduledTask -TaskPath '\' | Where-Object { $_.Triggers } | Select-Object TaskName, State, Author
Get-NetTCPConnection -State Listen | Sort-Object LocalPort | Select-Object LocalAddress, LocalPort, OwningProcess
powercfg /qh SCHEME_CURRENT | Out-File power-before.txt

foreach ($name in '<task>', '<task>') {                    # the ones the human wants stopped
    $xml = Export-ScheduledTask $name
    [IO.File]::WriteAllText("$HOME\$name.xml", $xml)       # brings the task back as it was; keep it on the desktop
    $task = [xml]$xml; $task.Task.Triggers.RemoveAll()
    Register-ScheduledTask $name -Xml $task.OuterXml -Force | Out-Null
}
```

- **Check:** after a restart, `nvidia-smi` shows no model, and the ports those programs used are closed.

### Step 3: power and waking

On the laptop, if the human wants full power while it is plugged in:

```powershell
$cpu = '54533251-82be-4824-96c1-47b60b740d00'; $pci = '501a4d13-42af-4429-9fd1-a8218c268e20'
powercfg /setacvalueindex SCHEME_CURRENT $cpu 893dee8e-2bef-41e0-89c6-b55d0929964c 100    # lowest processor speed in %, was 5
powercfg /setacvalueindex SCHEME_CURRENT $cpu 36687f9e-e3a5-4dbf-b1dc-15eb381c6863 0      # saving before speed, was 45
powercfg /setacvalueindex SCHEME_CURRENT $cpu 36687f9e-e3a5-4dbf-b1dc-15eb381c6864 0      # the same for the fast cores, was 45
powercfg /setacvalueindex SCHEME_CURRENT $cpu 0cc5b647-c1df-4637-891a-dec35c318583 100    # cores kept awake in %, was 4
powercfg /setacvalueindex SCHEME_CURRENT $pci ee12f906-d277-404b-b6da-e5fa1a576df5 0      # PCI Express saving, was 2
powercfg /setactive SCHEME_CURRENT
```

Waking: `Get-NetAdapterPowerManagement` must say that *WakeOnMagicPacket* is enabled for the network card, and `powercfg /devicequery wake_armed` must list the card. Its MAC address goes into `peer.wake` in `desktop-bridge.yml`.

- **Check:** `python scripts/sleep_test.py`, once steps 6 and 8 are done.
- **Can go wrong:** a laptop that was shut down does not hear a wake packet over Wi-Fi. Use Sleep.

Staying awake: Windows sends a laptop that was woken with nobody at it back to sleep after 120 seconds (hidden setting `UNATTENDSLEEP`), also in the middle of work, and ignores programs that ask it to stay on. `..\laptop\stay-awake.ps1`, which every launcher loads, sets it to 0 on mains power while something runs. A watcher of its own sets it back after the last one has ended, even if that was killed.

- **Check:** `powercfg /q SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP` says 0 while its agent runs, and 120 (0x78) some seconds after it stopped.

### Step 4: the model

1. Put the engine and the model on the laptop, and keep the model's settings in one place, from which the scripts read them: a Strata profile, or with a llama-server a task that runs `powershell … -Command "& '<server>' <options>"`. Here there are two profiles.
2. `python scripts/context.py find 163840 245760` finds the largest context that stays on the GPU. It was 218,112.
3. Write it everywhere it is needed, always the same number: the model's run config (`~\llm-control\laptop\strata`) or task, and in `~\llm-control` `laptop\phone-dsh.patch.yml`, `laptop\phone-opencode.json` and `LAPTOP_CONTEXT` in `phone-metrics.py`. Look for profiles that the human starts by hand, too.
4. For pictures, get the model's image tower (an `mmproj` file) and try it: `python scripts/pictures.py --add "--mmproj <file>"`, with `--no-mmproj-offload` if the GPU has no room. Then enter it in the profile or task, and `input: [text, image]` in the model lists.
5. All models get one address: llama-swap (`winget install mostlygeek.llama-swap` on the laptop) with `~\llm-control\laptop\llama-swap.yaml`. It loads the model that a request names, and the other one makes room.
6. One script loads a model or none: `..\laptop\switch-local-model.ps1 muse | qwen4 | off`. It starts llama-swap outside of whoever asked for it, waits until the model is ready, and ends with an error if that fails. "off" unloads the model; llama-swap itself stays as long as DSH or OpenCode runs there, so that a model can be chosen in them.

- **Check:** `python scripts/context.py now` shows the speed from the search. `/props` and `/apply-template` of the model server show the thinking level and sampling as they were.
- **Can go wrong:** see *Speed and model* in the pitfalls.

### Step 5: programs for its agent

```powershell
python ..\laptop\agent-tools\deploy.py       # on the desktop
```

It installs PowerShell 7, ripgrep and other commands, a Python with packages and a browser into `C:\agent-tools`, with checksums. Nothing goes on the system's PATH.

- **Check:** `C:\agent-tools\installed.json`, and `C:\agent-tools\bin\checkup.ps1` on the laptop.
- **Can go wrong:** browsers and installers hang when they are started from the home folder. DSH's sandbox had once worked there and left a *Low* label on it, so programs from there got low rights. Keep programs outside, and never let DSH work in the home folder itself.

If the label is already there, ask the human, then run `..\laptop\agent-tools\withdraw-sandbox-label.ps1` on the laptop. It took 62 s here, saved the old permissions in `C:\agent-tools`, and `-Restore <file>` brings them back.

### Step 6: the phone page

```powershell
& "$HOME\llm-control\laptop\deploy-laptop.ps1"      # the laptop's half, and its three tasks
```

The tasks run with administrator rights, also while nobody is signed in: the agent there is meant to maintain the laptop. So whoever reaches the two pages can change everything on it.

- **Check:** press every button. DSH took 15 to 20 s to start and 4 to 9 s to stop, OpenCode 9 to 14 and 4 to 10, the model 30 to 45 and 13.

### Step 7: the same DSH and OpenCode as on the desktop

```powershell
python "$HOME\llm-control\laptop\sync-laptop.py"          # what differs; changes nothing
python "$HOME\llm-control\laptop\sync-laptop.py" apply    # copies it, and starts again what was running
```

- **Check:** the script compares every file by its hash at the end, which takes 50 s. The first copy of DSH was 70,648 files and 858 MB. Start DSH on the laptop from the phone page, then `python scripts/laptop_dsh.py`.
- **Can go wrong:** plugins that belong to the desktop's engine must stay out. They are in `LEFT_OUT`.

Both copied together were 75,515 files. The laptop's OpenCode became the same one as the desktop's, with all plugins and tools; its own commands and model stayed.

### Step 8: the chat

It runs inside the DSH from step 7, as on the desktop, so there is one harness and one page. The first time only:

- The folders `bin` and `chat-files` in the home folder, and `__LAPTOP_DATA__\harness-data` for its history.
- A random token, the same in `peer.tokenFile` on the desktop and in `auth.tokenFile` on the laptop.
- If its agent may do everything: the user's environment variable `DSH_PERMISSION_MODE` = `danger-full-access`. The removal guard still asks, and its question appears in the chat.

Every time: test, check the types and build with the commands in [HARNESS-BRIDGE.md](../HARNESS-BRIDGE.md), then

```powershell
python ..\deploy_bridge.py both --tasks      # plugin, settings, scripts and the models' tasks; restarts nothing
```

and restart DSH on the desktop. The laptop's DSH starts with the first message.

What makes it the laptop's end is `..\laptop\chat-agent.patch.yml`: the plugin with `device: laptop`, its own preset with only the tools that a chat needs, and when it may stop. `phone-dsh.mjs` applies it if it is there.

- **Check:** `http://127.0.0.1:4100/api/state` says that the laptop is `online`. Write `@laptop say hi` in the chat, and look at the chat in the laptop's DSH on the phone. Then `python scripts/idle_test.py`.
- **Can go wrong:** a new DSH that starts too early finds its port still taken. Wait 4 seconds between stop and start. And a second harness only for the chat looks simpler at first, but nobody can see it at work, and everything has to be set up twice. This is how it was here in the beginning.

### Step 9: tell the agents

- The laptop's `AGENTS.md`: only facts and rules, short, because its model reads it in every chat. Its source is on the desktop, and `deploy_bridge.py` copies it.
- The desktop's `AGENTS.md`: the `laptop_*` commands, that the laptop is slow and gets one complete task instead of many small ones, and the command from step 7.
- The rules that come with the `laptop_*` tools are in the plugin, `src/tools.ts`.

Then test (next section), tidy up, and tell the human what changed and what is open.

## 4. How to test

All tests use the real machines, the way the human would. The scripts take the laptop for themselves with the file `scenarios\runs\hold` and wait while the bench runs (`runs\busy`). If one was killed, remove its `hold` by hand; the file says whose it is.

Begin with `context.py now`, which changes nothing.

| What | Command | Good looks like this |
| --- | --- | --- |
| Everything at once, after every update | `check_all.py` | A minute later: `Everything works.` It opens all pages on both devices, tries the ports that must be closed, asks the lock, looks for sessions that DSH hides from its list by mistake, and has both agents answer. |
| The plugin | Commands in [HARNESS-BRIDGE.md](../HARNESS-BRIDGE.md) | All tests pass. `STRESS_COUNT=40` adds 280 rounds of random use with outages, stops and restarts, and found three rare bugs. The types fit the source and the installed DSH. |
| Speed | `context.py now` | Reads 1,300 to 1,400 tokens/s and writes 33 to 35. The number outside the GPU does not grow while reading. |
| Pictures | `pictures.py` | True descriptions. 18 to 30 s each with the tower in normal memory, 2 s on the GPU. Text is as fast afterwards. |
| An ordinary laptop again | `idle_test.py` | A minute after the limit: agent and model gone, 0 MiB on the GPU, nothing keeps it awake. The next answer comes after 37 s, or about a minute if the laptop has fallen asleep meanwhile, or 20 s if only the agent has to start. |
| Sleep and wake | `sleep_test.py` | Asleep 20 s after the button, and it stays asleep with the page open. After a message: online in 9 to 23 s, answer in 29 to 56 s, and it stays awake while its agent runs. After the Wake button: 13 to 23 s. |
| The copied DSH | `laptop_dsh.py` | Browser, research and shell in 44 s. Voice 3.2 s the first time, then 1.4 s, on the CPU. |
| Is a change faster? | `repeat_steps.py` | Compare medians of at least four runs. |
| Nothing private | `leakscan.py <folder>` | `CLEAN`, for a repository with its whole history |

### The bench

[scenarios/bench.py](../scenarios/bench.py) plays the human: it types in DSH, writes in the chat, sends pictures, waits for a certain moment, and causes trouble.

```powershell
python ..\scenarios\bench.py run translate picture rapid    # one after the other
python ..\scenarios\bench.py show rapid                     # what both agents did, with times
python ..\scenarios\bench.py table                          # one line per run
node ..\scenarios\appshot.mjs chat.png "part of the title"  # the live chat on a phone's screen; only looks
```

| Kind | Scenarios and minutes |
| --- | --- |
| Short | `translate` 0.4, `picture` 0.6, `rapid` (four messages in a row) 1.1, `news` 1.3, `typos` 1.6 |
| Work for both | `disagree` 2.2, `handback` 3.1, `pdf` 3.9, `network` 6.1, `software` 9.6, `research` 13.8 |
| Long, ten turns each | `long-mixed` 5.1, `long-speech` 4.7, `long-research` 7.2, `long-debug` 7.6, `long-app` (a small project that keeps changing its mind) 17.3, `long-shopping` 17.7 |
| One thing each | `new-version` 1.8, `picture-other` 1.4, `stop-both` 2.3, `job-later` 6.7 |
| Shared work | `split-work` 1.0, `csv-together` 1.3, `faster` 1.9, `beginner` (one writes instructions, the other follows them word by word) 2.8, `train-together` 3.6, `strict-review` 4.9, `flaky` 7.2 |
| Files both ways | `check-bill` 1.1, `csv-from-phone` 1.2, `invoice` 1.2, `screenshot` 1.5, `trip-costs` 1.8, `chart` 2.1 |
| Everyday life | `secret-number` 1.2, `other-language` 1.4, `bedtime` 1.4, `few-words` 2.7, `fact-check` 2.7, and about twenty more |
| A model plays the human | `play-shop` 2.4, `play-homework` 3.3, `play-skeptic` 3.3, `play-party` 4.2, `play-traveler` 10.3, `play-developer` 10.6, and two more. Every run is different. |
| Endurance | `very-long` 10.0 fills a model's memory, `joins-late` 1.1 asks the device that was not there |
| Trouble on purpose | `cold-desktop` 1.4 and `desktop-gone` 1.7 unload and restart the desktop; `other-model` 3.6 changes the laptop's model in the middle; `resume` 1.1 and `long-steer` 8.1 restart the laptop's agent in the middle; `long-outage` 3.1 also unloads the model and cuts the connection |

Most of what is in the pitfalls came from reading these conversations as the person in them would, and asking at every message: did I need to read this? The biggest gains:

- One agent leads and the other checks its answer, instead of both answering. The second one then found real mistakes: hours that do not add up, a streak longer than the number of days, a source that says less than claimed.
- Files that an answer names go along to the other agent.
- An agent with nothing to add reacts with 👍, which the app shows as a badge.
- What the agents write to each other is folded in the app.
- An agent that was not asked so far knows how much of a long chat it missed, and finds the rest in a file. Before, it denied that it was ever said.
- A project that the desktop has built comes along to the laptop by itself. Before, the laptop wrote its own version, and the human had to carry the files.
- A model plays the human (`play-…`). It asked what nobody had planned: "where did you get that from?" revealed prices made up to fill a gap.
- A picture that an agent makes for the chat stays a temporary file. The chat keeps its own copy, and nothing lies around.

After each run, read `chat.txt` and `chat.png` (what the human saw), `transcript.jsonl` (what the agents did) and `left-behind.json`. Four questions: Did every message get its answer? Did somebody do the same work twice? Which step cost the most time? What was left behind?

Rules that kept this safe: a test never answers a permission prompt, never deletes by name, and is quiet: `"quiet": true` for its chats and for restarts, so that nothing notifies the phone.

## 5. Pitfalls

All of these happened.

**Speed and model**

| Symptom | Cause | Fix |
| --- | --- | --- |
| Everything the agent starts takes four times as long as by hand, and the model takes a minute to load | Windows slows down programs without a window. The power plan, a task's priority and the switch `PowerThrottlingOff` changed nothing. | `full-speed.ps1` in every launcher: a job with a priority above normal. The same work took 0.5 s instead of 2.1 s, and loading the model 25 s instead of 57 (7 instead of 19 when the file was still in memory). |
| Reading is up to four times slower than it should be, though memory looks fine | The context is too large. One step more is enough for a part to leave the GPU, and it only shows while the model reads. | `context.py find` |
| The context search says too much fits | It looked at an idle model, or used a short text | Read 10,000 tokens at every size |
| The model is suddenly four times slower for some minutes, then normal again | The laptop itself limited its graphics card, to 50 W instead of 175, with the charger connected. It looked like a context that is too large, because it happened late in a long chat. | Look at `nvidia-smi --query-gpu=power.draw,utilization.gpu` before suspecting the model, and repeat the test. `context.py fill` proves that the whole context is fast. |
| `unknown projector type` | The engine is older than the support for this image tower | A newer build only for this model, next to the old one |
| A setting looks twice as fast in one run, and not in the next | One run each. The length of an answer varies more than the setting does. | `repeat_steps.py` |
| The agent looks at the same picture twice (81 s instead of 33) | It got the picture in the message and opened the file as well | Give it only the file |
| More than 90 % of the time is the model writing | Every tool call is a full round of the model | A preset of its own with 17 tools instead of 39, and no to-do list, which alone took 17 to 25 % |

**Sleep and network**

| Symptom | Cause | Fix |
| --- | --- | --- |
| After a restart nobody can reach it until somebody signs in | Tailscale runs in the user's session | `tailscale set --unattended=true` |
| It falls asleep two minutes after a remote wake, in the middle of work (`Sleep Reason: System Idle`) | A hidden timeout for a wake with nobody there. It ignores programs that ask to stay awake. | `stay-awake.ps1`, step 3 |
| A message sent right after the laptop was freed takes a minute longer | Nothing kept it awake any more, and nobody had touched it for hours, so Windows sent it to sleep at once: in the middle of the start command. ssh then waited for a dead connection | `stay-awake.ps1` leaves a minute's grace. The start command uses `ServerAliveInterval`, so a broken connection shows after about 12 s, and the start is tried again at once |
| It wakes up for no reason | An attempt to reach its address in the home network is enough | Use that address only when there is work |
| The wake packet does nothing | It was shut down, not asleep | Sleep |
| The safety timer of the sleep test did not wake it | `powercfg /waketimers` showed none. The reason was not found. | The test checks this and stops. Have somebody near the power button. |

**Agents and chat**

| Symptom | Cause | Fix |
| --- | --- | --- |
| An answer never appears in the chat | A message arrived while the agent finished. The turn went on, and only its last text was posted. | Post every finished answer |
| A reminder or a finished job wakes the agent, and its answer stays in DSH | Such a turn has another source, and a chat message looks like typed text in the log | The chat's own list of messages decides what belongs to the chat |
| "Run the new version over there" fails, because the file is only on the desktop | The laptop only got files that an agent sent on purpose | Files that the desktop's answers name go along with the next message |
| An agent waits for an answer that nobody can give | Its question was only visible in DSH | Questions appear in the chat with buttons |
| A finished turn goes on for no reason | Information for later was delivered at once | Keep it until the next tool call |
| Both agents say the same, or build two versions of the same script | Each was asked and did not see the other | One leads. The laptop gets a message to both together with the desktop's answer, and checks and completes it. |
| The model stays loaded after its agent was restarted | Only the running agent knew that it had loaded it | A small file remembers it |
| "stop" waits in line | It was treated like any message | It interrupts |
| Hidden tools still reach the model | `hiddenTools` does not cover tools that come from the preset | A preset without them. Look at the request the model really gets. |
| The agent is busy although it only waits | It kept its turn open until a certain time | A job in the background, then end the turn |
| Web search stops after about six searches | The limit for use without a key | The desktop's own search on both devices: DuckDuckGo in an invisible Chrome, with a key only as the fallback |
| Asked for the folder `tools\twins`, the agent makes one called `wins` | The model reads `\t` as a tab, although the text reaches it unchanged. It had a rule against this in `AGENTS.md`, and did it again: 4 of 4 times. With the full path, 8 of 8 were right | Give full paths |
| The human is asked for permission again and again, for scratch folders | The agent removes the old one before it makes a new one | A rule with the command that makes a folder with a new name each time |

**Windows, DSH and OpenCode**

| Symptom | Cause | Fix |
| --- | --- | --- |
| The browser never starts, and an installer hangs for 200 s instead of 8 | The *Low* label on the home folder (step 5) | Programs in `C:\agent-tools` |
| The plugin compiles but does not work | The installed DSH is older than the source | Check the types against the installed one: `tsconfig.installed.json` |
| DSH refuses a new entry in a session | It cannot take one while it announces another | Do it in the next microtask |
| A write fails with "operation not permitted", rarely | Windows refuses to replace a file for a moment | Remember the write and repeat it |
| Deleting several chats quickly gives an error, and the text of one stays on the disk | Two parts of the plugin saved the same list at once, under the same temporary name | One writer per file. What a cut-off deletion leaves is cleared away at the next start |
| Every stop of DSH leaves folders in Temp, hundreds after some weeks | Windows has no signal to ask a program to end, so every stop was a kill, and DSH only tidies up when it may end by itself | `stop-node.mjs` lets it deliver that signal to itself; the kill comes after, if still needed |
| Dashes and quotation marks are garbled after an edit | Windows PowerShell read UTF-8 as the old code page | Read and write with an explicit encoding |
| A Python script dies while printing | The console's code page lacks a character | `PYTHONUTF8=1`, or `sys.stdout.reconfigure(encoding='utf-8')` |
| `if exist X del X & mkdir X` does not make the folder | Everything after `if` on the line belongs to it | One command each |
| OpenCode's browser tool does nothing | OpenCode's own runtime cannot drive the browser | The engine runs in a Node process |
| Voice input refuses a WAV file | It wants 16 kHz, one channel, 16 bits and the plain header of 44 bytes | Write the file again, as in `laptop_dsh.py` |
| The home screen shows a letter instead of the icon | DSH had no icon and sent it with the wrong type | A PNG, sent as `image/png` |
| A sandboxed agent can leave its sandbox, and nothing shows it | DSH's inspector (`experimental-inspector`, port 9230) runs any code inside DSH for every program on the PC, without a sign-in. The sandbox limits writing, not the network | Off in the web profile. After every upgrade: `curl http://127.0.0.1:9230/json/version` must fail on both devices |
| Deleting a conversation in DSH fails with "still being written by another process", although it is idle | DSH opens a conversation on its first use, throws the handle away, and so can never close it again (`agent.ts` of its session controller, three places) | It goes after a restart of DSH. Chats are not affected: the plugin keeps its handles and closes them |
| The laptop's agent restarts the laptop, promises to go on afterwards, and nothing happens | Nothing starts at boot there, and its task counts as done | Its tool `restart_laptop` leaves the task open and a note in `harness-data\restart.json`. The desktop starts it again, and it goes on with the note. Measured: 3 min 9 s from the order to the answer |
| The agent updates Node on its own device, stops in the middle, and Node is gone. The chat cannot start it again: "DSH did not start on the laptop" | The installer ends every program that uses Node, also DSH. As a child of the agent it then ends itself, after it has removed the old version | The laptop's `winget` starts installers outside the agent. If it has happened: run the installer from `C:\agent-tools\tmp\WinGet` over SSH (`msiexec /i ... /qn`); the agent then starts by itself |
| The model has just been called healthy, and a second later it is gone | It was started over SSH, by the phone page or a script. Windows ends everything a remote connection has started when that closes | Start it through WMI (`Invoke-CimMethod Win32_Process -MethodName Create`), as `switch-local-model.ps1` does |
| An agent stops the model or the DSH it runs on, "to restart it", and nothing more happens | Its turn needs one more answer of that model. Of ten tries on one evening nine ended like this, also with a script outside of the agent, because that stopped the model within seconds | Restart with a tool that ends the turn first and then writes to the agent. For work in between: `restart-watchdog.ps1` of the skill `software-update` |
| A script waits for `/health`, reports success, and the agent gets 404 | The old server was still there and said `ok` for itself | Compare the name in `/v1/models` |
| After an update of the NVIDIA driver the agent never answers again, although the model server says `ok` | The driver has taken the GPU away from the running server. It accepts requests and computes nothing: 0 MiB, 0 % in `nvidia-smi`, and `/slots` never changes | The plugin watches `/slots` while an agent waits, and starts such a model again. That needs a server that says there how far it is, such as llama-server. Strata does not: restart the model by hand |
| The model is back after 40 s, but the task has failed with `503: Loading model` | DSH repeats a request five times within 15 s, and then the task ends | `retryPolicy` of the laptop's model routes in `phone-dsh.patch.yml`: up to three minutes |
| An installer without a window hangs for half an hour | It waits for a window that nobody can see | The laptop's `winget` watches how much its installer works, and stops one that has done nothing for six minutes |
| After an update, the desktop's model fails with `upstream command exited prematurely`, and every new start is refused with "Another action is still running" | An agent had started the model from its own script. Started that way, it cannot write to any temp folder (why is not known) and ends at once. Desktop Controls went on waiting for it, up to 15 minutes | `llm-control\ask-controls.ps1 start <model>` has Desktop Controls start it. A start whose service has gone now ends at once |

**Testing and deploying**

| Symptom | Cause | Fix |
| --- | --- | --- |
| Going back installs the wrong version | Two deployments ran at once and shared the folder for the way back | One agent deploys |
| The phone rings all night | Chats that a test starts in the app, and every restart of DSH through Desktop Controls, notify like real ones | `"quiet": true` in both requests: such a chat gets a name that the notifier does not follow, and a restart reports only failures. After the first run, look into the notifier's log. |
| The phone gets results of three weeks ago | The list of what had been told already held 1,000 entries, and starts and stops of models filled it up | Nothing older than a day is told, and such jobs are counted on their own |
| The new version behaves like the old one | The bundle is made from what `tsc` wrote, and `tsc` had only checked | Build in the order of `HARNESS-BRIDGE.md`, then search the installed file on both devices for a new sentence |
| Many scenarios fail in the same second | DSH was restarted under them | Take `runs\hold` first |
| A run stops and waits for a person | Its task needed a deletion, and that asks | The bench allows what touches only its own test folders. It reads the command for that, so try such a check with nasty commands first: at the beginning, a test folder's name in a comment was enough |
| A test of deletions fails now and then, only under load | It read the file every 5 ms, and Windows does not replace a file while somebody reads it | Look a few times a second |

## 6. How the work was done

- **Look, change one thing, measure, keep or undo.** Before and after under the same conditions. A real run after every change, not only unit tests.
- **Read the transcripts.** Most improvements came from reading what both agents did in a run that had worked.
- **One lock for one laptop.** Nobody tests or deploys without it.
- **Somebody else looks for holes.** What protects something gets a review by an agent that has not built it, gets the threat but not the opinion, and may try attacks on a copy. Here it found the two ways around the lock that its builder and I had both missed, because they lay next to it.
- **Teammates for separate areas:** the chat app's look, the phone page, the laptop's tools, the public projects. Each got the human's own words, the files that are theirs, what they must not touch, how to test, and what to report. Only one agent deployed the plugin.
- **Tidy as you go.** Every test makes a folder of its own and removes it. Every change says how to undo it.
- **Asked the human:** the repair of the home folder, what becomes public and under which license, how to split the projects, and to sign in to the account. **Decided without asking:** the engine for pictures, where each image tower runs, 30 minutes until idle, and the wording of the agents' rules.
- The other answers in section 2 came along the way, some only after something had been built differently. That is why they are questions for the start now.

Mistakes that had to be corrected:

- The slow programs were first blamed on the power plan and the task's priority. Running the same work in the foreground and in the background showed the cause.
- The first context search measured an idle model, and its result was too large.
- The human was told that hidden tools were gone before the real request had been checked. They were still there.
- The test bench was suspected of deleting two chats. It had not. Ask first.
- The chat app was redesigned without a request for it. The human wanted the old look back.
- One run each promised 30 → 18 s. Four runs each showed 15 → 12 s, and zero for another kind of step.

## 7. A third device

What works for another device once the addresses are changed: steps 1 to 5, waking, `scripts`, `PeerLink` in the plugin (one object per device), and the laptop's half of the plugin. `settings.json` describes one device, so give the next one its own copy of this folder's settings.

What assumes exactly one desktop and one laptop:

| Where | What |
| --- | --- |
| Plugin `src/router.ts` | `DEVICES`, `Audience`, `otherDevice`, `parseAudience`, the lists `pending` and `responded` |
| `src/config.ts`, `src/store.ts`, `src/remote.ts`, `src/http.ts` | One `peer`; checks for the two names; `/api/laptop/wake` and `/api/laptop/release` |
| `src/manager.ts` | One `client`, `link` and `peerModel`, one `peerSessionId` per chat; `sendToLaptop`, `fetchFromLaptop`, `wakeLaptop`, `releaseLaptop`, `informLaptop`, `deliverQueued`, `exchange` |
| `src/tools.ts`, `src/harness.ts`, `src/client/rows.ts` | The `laptop_*` tools, the names of the speakers, the rows in the DSH page |
| Chat app `src/lib` | `types.ts`, `devices.ts`, `format.ts`, `normalize.ts` |
| Chat app, elsewhere | `App.tsx`; in `components`: `ChatMenu`, `Avatar`, `MessageHistory`, `ApprovalBubble`, `ConversationSidebar`, `LoginScreen` |
| Phone page | `phone-laptop.py` (addresses and commands at the top), `phone-control.py` (`/api/laptop-action`, `laptop=1`), `phone-control.html` and `.js`, `phone-metrics.py` (`laptop_*` tables, `LAPTOP_CONTEXT`), `laptop\phone-read.js` (ports) |
| Copying and testing | `sync-laptop.py`, `deploy-laptop.ps1`, `deploy_bridge.py`, `agent-tools\deploy.py`, `llama-swap.yaml` and `switch-local-model.ps1` (profiles, ports and names of the models), `bench.py` |

The plugin is in `packages/experimental/conversation-bridge`. To find every place: `grep -rnE "laptop|desktop" src`.

An order that keeps everything working in between:

1. Devices come from the settings: a list with name, address, MAC, ports and paths. Two entries must behave exactly as today.
2. The plugin's manager gets one link, client, queue and model state per device.
3. The tools get a `device`, with the only one as the default. `@name` works for every device in the list.
4. The chat app takes its devices from `/api/state` instead of its own list.
5. The phone page gets the same list for its menu, buttons and metrics.
6. Copying, deploying and the bench get the device as an argument.

Every step passes the unit tests and one short bench run before the next.

## 8. Where everything is, and how to undo it

| Part | Desktop | Laptop | Undo |
| --- | --- | --- | --- |
| Plugin | Source: `packages/experimental/conversation-bridge`; settings: `..\desktop-bridge.yml`, `..\laptop\chat-agent.patch.yml` | `~\.dsh\chat-agent.patch.yml`, `~\bridge-install`, and the plugin in `~\.dsh\profiles\web\node_modules` | `python ..\deploy_bridge.py both --rollback`, then restart DSH. It keeps one earlier version. |
| The chat as a whole | An entry in `~\.dsh\profiles\web\cordis.patch.yml`; its history in `..\harness-data` | `~\chat-files` | Take out the entry and restart DSH |
| The laptop's end of the chat | `..\laptop` | `~\bin`, `~\__LAPTOP_DATA__` | Delete `~\.dsh\chat-agent.patch.yml` and restart its DSH: then that is an ordinary DSH again |
| Its programs | `..\laptop\agent-tools` | `C:\agent-tools` | Take the rows that name the folder out of `chat-agent.patch.yml`, deploy, delete the folder |
| Models | `~\llm-control\laptop\llama-swap.yaml` and `serve-swap.ps1`; `..\laptop\switch-local-model.ps1` | The same in `~\llm-control` and `~\bin`; Strata profiles `laptop-muse-strata` and `laptop-qwen4-strata`, their launch settings in `%LOCALAPPDATA%\Strata\launch` | `strata profile history <name>` and `strata profile rollback <name>` |
| Phone page | `~\llm-control`, its laptop part in `laptop` | `~\llm-control`, tasks `PhoneDsh`, `PhoneDshDesktop`, `PhoneOpenCode` | Unregister the tasks; delete the files that `deploy-laptop.ps1` lists |
| Copied DSH | `sync-laptop.py` | `AppData\Roaming\npm\node_modules` | The laptop's earlier DSH was kept there as `dsh-before-<date>` |
| Tasks that started by themselves | The saved XML files | | `Register-ScheduledTask <name> -Xml (Get-Content <name>.xml -Raw) -Force` |
| Power, reachability | | | Step 3 with the old values; `tailscale set --unattended=false` |
| Lock with Face ID or a password, if you use [owner-lock](https://github.com/IdrisAppliedAIResearch/owner-lock) | Its folder; what runs is in `%LOCALAPPDATA%\owner-lock` | One of its own, if you want it there too. It starts and ends with the pages | `node switch.mjs off`, which takes the laptop along, for the laptop alone `node laptop\laptop.mjs off`; `node install\guards.mjs undo` for the guards |
| Permissions of the home folder | | | `withdraw-sandbox-label.ps1 -Folder <folder> -Restore <file>` |

More places, the ports and the security rules are in [HARNESS-BRIDGE.md](../HARNESS-BRIDGE.md).

Ask before deleting anything here that you did not make.
