# Shared chat: desktop agent, laptop agent, and you

The chat is a DSH plugin, `packages/experimental/conversation-bridge` in the DeepSeek Harness repository. It runs inside DSH on both devices, so every chat is also a session in the DSH of the device that works on it, under the same name. Nothing about it starts at boot.

## Using it

- **In DSH on the desktop:** tell the agent to work with the laptop. The first time a session does, a chat for it appears in the chat app.
- **In the chat app:** `https://__DESKTOP_HOST__:8446/group/`, while DSH runs. Choose who should answer, or start a message with `@desktop` or `@laptop`. With neither, both answer: the desktop leads, and the laptop then checks and completes that answer instead of doing the same work again. What only the laptop can know, the desktop passes on to it. A 👍 means it has nothing to add. It goes ahead alone only if the desktop cannot begin within 20 seconds, for example because its model is still loading, or after 10 minutes.
- **In DSH on the phone:** the desktop's at `https://__DESKTOP_HOST__:8445/`, the laptop's at `https://__LAPTOP_HOST__:8445/`. The chats are in the list at the left, under PycharmProjects, and can be watched at work there.
- **In Desktop Controls** (`http://__DESKTOP__:4098`): choose Laptop in the header. Its model, DSH, OpenCode, sleep, wake and shutdown are there. DSH says when it works on a chat.
- **With Claude:** the chat "Claude" in the same app is between you and a Claude Code session on the desktop alone. The agents see nothing of it, and nothing said there starts them. Under the name stands whether Claude is there; otherwise your messages wait. Any session can be the other side: tell it to read `claude_chat.py` in `agent-channel` and to stay in touch with you there. The first time it does, the chat appears.
- `chat-on.ps1` gets both devices ready ahead of time. `chat-off.ps1` frees the laptop and stops DSH. Neither is required: starting DSH is enough, and the laptop starts when it is first needed.

## How it behaves

| Situation | What happens |
| --- | --- |
| Laptop asleep | A wake-on-LAN packet is sent over the network, Wi-Fi included, and the message waits. |
| Laptop off or away | It cannot be woken over Wi-Fi when it is fully off, so use Sleep instead of Shut down when you want to reach it later. The message waits up to 60 minutes and is delivered if the laptop returns. After that it is dropped, never run late. |
| Laptop on, its DSH not running | The desktop starts it over SSH, in your session if you are signed in, otherwise without a desktop. It is the same DSH that you start from Desktop Controls. |
| No model loaded on the laptop | Muse Glimmer is started. Another healthy model is used as it is. A loading model is waited for. |
| Model cannot start | The task fails with the script's reason, for example VRAM in use. |
| The laptop's model is started again in the middle of a task, or its graphics driver is updated | The agent waits for it for up to three minutes and goes on where it was. A model that takes requests but computes nothing is noticed after about two and a half minutes and started again, at most once in half an hour, and only if its server says how far it is. Strata does not. One that you have stopped yourself stays off. |
| Laptop busy | The desktop agent's extra messages are refused, unless it is correcting the running task or queueing another. Yours reach the running task at its next step. |
| You write "stop" while an agent works | It stops at once, like with the stop button. |
| The laptop's agent has to restart the laptop, for example after updates | It uses `restart_laptop` with a note for itself. Its task stays open, the desktop waits for the laptop and starts its DSH again, and the agent goes on with its note. That takes about three minutes. It refuses while somebody is signed in and the screen is not locked, unless you agree. "Stop" during the countdown of 12 seconds takes it back. |
| An agent has to restart DSH, OpenCode or the model it runs on | It uses `restart_service` with a note for itself. That ends its turn, a program outside restarts the service, and then the same session gets a message with the outcome and the note, and goes on. In a chat the task stays open meanwhile. It works in every session, also in those that belong to no chat, and in OpenCode. Before DSH or the model restarts, it waits until DSH's other sessions are finished with their work. It refuses while another OpenCode chat that it would cut off is at work, and while one of your scheduled tasks runs or is about to. |
| An agent has to restart the whole desktop | `restart_service` with `computer`. It refuses while you are signed in and the screen is not locked, unless you agree. A task that runs once, at the next start within an hour, brings back DSH and the model that was loaded, and the agent goes on. After a restart of your own there is no such task, and nothing starts. |
| Laptop harness or device restarts mid-task, without that | The task is reported as interrupted. It is never rerun on its own. |
| The laptop cannot finish its part of a message to both agents | The desktop agent is told what it was about, and gives the laptop the next step if you still need it. |
| An agent has stopped halfway, and nobody goes on for a minute and a half | You get a notification that leads to the chat. There, the task can be repeated with a tap. |
| Laptop unreachable mid-task | The task stays open. The desktop agent is told after 10 minutes, and gets the result if the laptop returns. |
| Desktop DSH restarts mid-task | The laptop keeps working. The result is delivered when DSH is back. |
| Laptop without work for 30 minutes | It becomes an ordinary laptop again: DSH stops, and the model is unloaded if a chat had loaded it and OpenCode is not running. A reminder, other background work, and anything you do in that DSH yourself keep it on. The next task starts everything again, which takes 30 to 60 seconds. Set `idle` in the laptop's plugin settings to change this. |
| You start the laptop's DSH yourself | It stays on until you stop it, also when a chat had started it before. |
| Laptop woken over the network, and nobody at it | It stays awake while DSH or OpenCode runs there, and for a minute after that. Windows alone would send it back to sleep after two minutes, even in the middle of work, so `bin\stay-awake.ps1` switches that off meanwhile, on mains power. Afterwards it falls asleep as it normally would. |
| You send the laptop a picture | It is put in the chat's folder. The laptop reads its text in seconds, or looks at it itself, which takes about half a minute. |
| You send a document, such as a PDF or a table | It stays with the chat and opens there with a tap. Whoever you ask gets it, up to 25 MB. If you ask the other device about it later, it gets it then. |
| You send a voice message | The desktop writes down what it says, which takes a few seconds, and the agents get the words. They also appear under the recording in the chat. The app converts recordings of up to two minutes itself. |
| You ask for a reminder | It appears in the chat it was set in, and is deleted with it. For more than an hour ahead ask the desktop, because the laptop does not stay on that long. |
| The desktop's answer names a file or a project folder it has worked in | The laptop gets it with your next message, in the subfolder `from-desktop` of the chat's folder, up to 10 MB. A project comes in its current state each time it has changed, without rebuildable folders and without keys. "@laptop try it" just works. |
| Research on the laptop | It uses the same tools as the desktop: open search sources without an account first, Exa last, and a browser for pages that need scripts, also with nobody signed in. `llm-control\laptop\share-exa-key.ps1` gives it the desktop's Exa key. |
| An agent cannot get any further in its browser, for example at a sign-in | If nobody has the Browser tab of its DSH open, your phone gets a notification that opens exactly that browser, on either computer. You do it in the page, and the agent goes on by itself. |
| An agent sends or hands over files | They can be opened in the chat, as they were at that moment, even while the laptop is off. For answers, that covers files the agent made and names, and on the desktop also what it presents. A picture that only the chat needs is made in the temporary folder, so nothing is left behind. |
| No model loaded on the desktop | A chat message to the desktop starts Muse Glimmer. A laptop result waits instead of loading a model. |
| An agent needs your permission, for example to delete a file | The chat shows who asks, why, and the exact command, with Allow and Deny. Answering in that device's DSH works too. Your phone gets a notification that opens the chat. While a lock is on (see Security), an Allow for the desktop's agent needs Face ID or your password; one of them counts for a round of up to 10 minutes. |
| The desktop agent asks you a question | It appears in the chat as a message, with its options as replies to tap. Any reply to the desktop is the answer. |
| You ask one device about something you told the other | It hears the newest messages. If there was more, it knows how much is missing and looks it up in a file with the whole chat. |
| A chat gets longer than a model's memory | The agents never load the chat. With each message they get what is new to them, up to 16,000 characters, and look up older things in a file. Their own memory is the DSH session: when that gets long, the harness sums up its older part and goes on. On the laptop that takes about a minute with Qwen4 and about five with Muse Glimmer. |
| You send one message that is longer than a model can read, such as a pasted log | From 60,000 characters on, the agent gets its beginning, its end, and all of it as a file. |
| You archive or delete a chat's session in DSH | The chat goes on with your next message. An archived session comes back into the list. In place of a deleted one there is a new one, which is told what was said before. To delete a chat, do it in the chat app: that removes both halves. |
| Two chats want the laptop | One task at a time, in order. |
| Desktop agent loops | After 40 laptop tasks without hearing from you, it must stop and check in. |

An agent's final answer is delivered automatically. Steps and thinking stay in its own session. A finished laptop task wakes the desktop agent only if that agent asked for it, or was waiting on it. An agent's answer never starts a turn on the other device.

## Agent tools

| Tool | On | Purpose |
| --- | --- | --- |
| `laptop_send` | desktop | Give the laptop a task, with `files` it needs. `mode: steer` corrects the running one, `mode: queue` adds another. |
| `laptop_fetch` | desktop | Copy a file or folder from the laptop. Without a destination it is a working copy that goes away with the chat. In the workspace it never overwrites unless told to. |
| `laptop_wait` | desktop | Wait for the result. Ends early when you write. |
| `laptop_status` | desktop | Reachability, model, and current step. Does not disturb the laptop. |
| `laptop_interrupt` | desktop | Stop the laptop's work in this chat. |
| `message_human` | both | Write to you in the chat. Never starts the other agent, which sees it as context in its next turn. With `needs_you` it also rings on your phone, for when the work stands still without you. |
| `restart_service` | both, and OpenCode | Restart `dsh`, `opencode` or `model`, on the desktop also `computer`, and go on afterwards. |
| `restart_laptop` | laptop | Restart the laptop, and go on afterwards. |

Subagents do not get these tools. In the DSH page each call is one row, such as “Asked the laptop · Check the disk”, which opens to the full task or answer.

## Where things are

| | Desktop | Laptop |
| --- | --- | --- |
| Plugin settings | `agent-channel\desktop-bridge.yml` → `~\.dsh\profiles\web\cordis.patch.yml` | `agent-channel\laptop\chat-agent.patch.yml` → `~\.dsh\chat-agent.patch.yml`, applied by `llm-control\phone-dsh.mjs` |
| Models | `~\.dsh\cordis.patch.yml` | `llm-control\laptop\phone-dsh.patch.yml` → `llm-control\` |
| The laptop agent's programs | | `C:\agent-tools`, with everything it holds in `installed.json`; source in `agent-channel\laptop\agent-tools` |
| Restarting a service | `llm-control\restart\`: `restart.mjs`, and `service.ps1` with the steps for this PC. Both are part of [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls). OpenCode's half: `~\.config\opencode\plugins\restart-service.js`, part of [opencode-toolkit](https://github.com/IdrisAppliedAIResearch/opencode-toolkit) | the same places (source: `llm-control\restart\laptop-service.ps1` on the desktop) |
| Chat history | `agent-channel\harness-data\` | `__LAPTOP_DATA__\harness-data\` |
| A chat's files, deleted with the chat | `agent-channel\harness-data\files\<chat>\`: copies of what was sent and handed over | `chat-files\<chat>\`: sent there or made there |
| Listener | `127.0.0.1:4100` | `127.0.0.1:4101` |
| Started by | DSH | `bin\bridge-up.ps1` or Desktop Controls; both use `llm-control\phone-services.ps1` and its task `PhoneDsh`, or `PhoneDshDesktop` with somebody signed in |

The desktop opens one SSH connection to the laptop and reopens it when it drops. If the tailnet address does not answer it also tries the LAN address, but only while there is work, because even an attempt there can wake a sleeping laptop. The laptop never connects to the desktop. Deleting a chat removes the laptop's half completely, archives the desktop session if the app created it, and keeps the history in `harness-data\deleted\` for a week from then. If that is cut off, for example by a power failure, the next start finishes it.

## Security

- Both listeners are loopback only. The tailnet reaches the desktop one through Tailscale Serve, run as you and only while DSH runs.
- **A lock** can stand in front of the pages: [owner-lock](https://github.com/IdrisAppliedAIResearch/owner-lock) asks every device except the two PCs for Face ID or a password. While it is on, the deletion guards of DSH and OpenCode take an Allow only with a proof from it. The setting `serve.signInFile` makes the chat's address follow it. Without a lock, nothing changes.
- In the chat with Claude, every program on the desktop can write as you or as Claude. `claude_chat.py` tells the session what did not come from your phone.
- Local ports are open to every program on the PC, and a sandboxed agent may use the network. So nothing on them may run commands without a proof: DSH's inspector (port 9230) is off in both profiles, and the chat has no way to run a command by itself. OpenCode's port 4096 is one that does; its agents have no sandbox either. Against a program that is after it on purpose, the lock and the guards are a hurdle, not a wall.
- The chat asks for the text in `ui.token`. Only a file `no-auth` next to it that contains `1` turns this login off. Leave it on, unless only your own devices are in the network, or something else in front of the chat asks who is there. Requests from other websites are refused either way.
- With `DSH_PERMISSION_MODE=danger-full-access`, as in step 8 of the playbook, the laptop's agent has full access to the laptop. It asks only before it deletes something, and whoever can post in the chat can answer that, too. So they can act on the laptop. Leave the variable out if you do not want that.
- The laptop cannot run commands on the desktop or speak as you. It can wake the desktop's agent only with the result of a task that agent gave it. Files it hands over stay inside the folder they were asked for. `tests/hostile.spec.ts` plays a laptop that tries.
- What the laptop's agent answers is read by the desktop's agent. Both ask you before they delete anything.
- DSH's phone address signs in by itself, so `llm-control\dsh-phone-proxy.mjs` accepts only requests from its own page. Links from other pages may open it.

## Laptop models

Both models see pictures. They are behind llama-swap at `http://127.0.0.1:8000/v1` on the laptop, as on the desktop: the model that a request names is loaded, and the other one makes room, which takes about half a minute. So in DSH and OpenCode there, choosing the other model in a chat is enough. The address is there while DSH or OpenCode runs on the laptop, and while a model is loaded. Without a model it takes no GPU memory and does not keep the laptop awake; a minute after the last of them has ended it goes too. If it dies meanwhile, it comes back within seconds, three times in ten minutes at most. "off", also the phone page's Stop, unloads the model. If an agent is computing at that moment, requests are refused for four minutes, so that it does not load the model again. An agent that is busy with something else at that moment does load it with its next step: stop it in its chat first.

| | Muse Glimmer, the usual one | Qwen4 |
| --- | --- | --- |
| Name in requests | `glimmer-gsq-rco-iq3_xxs` | `qwen4-35b-a3b-ud-q4_k_xl` |
| Strata profile (`strata profile show <name>`) | `laptop-muse-strata` | `laptop-qwen4-strata` |
| Port behind llama-swap, for looking only | 8081 | 8080 |
| Context in tokens | 218,112 | 262,144, with 8-bit KV |
| Reads in chunks of | 512 tokens | 4,096 tokens |

`bin\switch-local-model.ps1 muse | qwen4 | off` loads a model, or none; the phone page uses it. The chat asks for `default`: the model that is loaded or just being loaded, otherwise Muse Glimmer. DSH and OpenCode ask for `address` when they start: llama-swap without a model. After a change to a model's settings: off, then the model. A changed `llama-swap.yaml` never unloads a model: it is read when none is loaded.

What a model is started with is in its Strata profile and the run config that this names. If the run configs are kept in `llm-control\laptop\strata\`, `deploy-laptop.ps1` copies them to where the profiles look. A context is written there, `llm-control\laptop\phone-dsh.patch.yml`, `llm-control\laptop\phone-opencode.json`, and `LAPTOP_CONTEXT` in `llm-control\phone-metrics.py`; keep them equal. A new model or another name also goes into `llm-control\laptop\llama-swap.yaml`, `phone-read.js` next to it, `llm-control\restart\laptop-service.ps1`, `laptop\switch-local-model.ps1` and `laptop\chat-agent.patch.yml` here, and `LAPTOP_MODELS` in `phone-metrics.py`. Then `deploy_bridge.py laptop --tasks`, which also checks the two profiles, and `llm-control\laptop\deploy-laptop.ps1`, and restart the laptop's DSH and model.

## Changing it

```powershell
# in __HOME__\__HARNESS__
node node_modules/vitest/vitest.mjs run packages/experimental/conversation-bridge/tests
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.client.json
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.installed.json
cd packages/experimental/conversation-bridge; node ../../../node_modules/tsdown/dist/run.mjs --config-loader native

python __HOME__\agent-channel\deploy_bridge.py both
```

The tests include random but repeatable use with outages, stops and restarts; set `STRESS_COUNT=40` for a longer run after changing anything about delivery. `tsconfig.installed.json` checks the plugin against the installed DSH release, which can be older than the source tree. Run it before every deployment and after every DSH upgrade. `playbook\scripts\check_all.py` then shows in a minute whether everything works together on both devices. `deploy_bridge.py app` publishes only the chat app, which is live at once. Deployment keeps one earlier plugin in `agent-channel\rollback`, which `--rollback` reinstalls, and restarts nothing: restart DSH from Desktop Controls, and the laptop with `bridge-down.ps1` (it starts again when needed).

The laptop's DSH and OpenCode are copies of the desktop's, and the laptop's end of the chat is added to that DSH. `llm-control\laptop\sync-laptop.py` shows what differs, and copies it with `apply`. How all of this was built and tested, and how to add another device, is in [playbook/README.md](playbook/README.md).

If something is wrong, look at `http://127.0.0.1:4100/api/state` first, then `llm-control\logs\dsh-web-*.err.log`.
