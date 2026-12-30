---
description: "A shared chat between one person and the harness agents on two devices, with durable delegation from the desktop agent to a slower laptop agent."
kind: "package-reference"
---

# @deepseek-ai/dsh-conversation-bridge

## Summary

This experimental plugin runs inside DeepSeek Harness on a desktop and on a laptop: on each device in the harness that the person uses there, so there is no second one to start, open or keep up to date. It binds each shared chat to one session per device, listed there under the chat's title, lets the desktop agent give the laptop agent work through tools, and serves the chat app. The desktop is the hub: it owns the turn ledger and makes every connection. The laptop accepts work and holds results until the desktop has them.

## Turn contract

- Every request for an answer is a `TurnRecord` in a per-conversation ledger, saved before it is acted on. It moves through `queued`, `delivered`, `preparing` and `working` to exactly one of `completed`, `failed`, `interrupted`, `cancelled` or `expired`.
- A turn is queued while the laptop is unreachable and expires after `peer.queueTtlMinutes`. Turns open when a harness stops are reported as `interrupted` and are never rerun.
- The laptop runs one turn at a time across conversations. A message with mode `steer` joins the running turn of its own conversation at the next step.
- A finished bridge turn publishes at most one `settlement` message. Intermediate assistant output is never published. While a goal is active, the settlement waits for its last round. A later turn that the harness starts by itself, for example after a background job, publishes its own settlement. On the laptop it is a turn in the ledger too, and `follows` names the message that began the work.
- What the person tells one agent is context for the other, which hears of it with its next turn. Only the newest 16,000 characters are told that way. If there is more, the agent is told how much is missing, and gets the whole chat as `whole-chat.txt`.
- The desktop leads. A message to both devices reaches the laptop together with the desktop's answer, to check and complete it, so that the two never do the same work. The laptop answers on its own only if the desktop cannot begin within `peer.desktopFirstMs` (20 seconds), or after 10 minutes. If the desktop agent hands the matter to the laptop as a task of its own, the laptop answers that task only. Messages to the laptop alone, tasks from the desktop agent and other conversations do not wait for this.
- A message that only says "stop" interrupts the agents it is for.
- A finished laptop turn wakes the desktop agent only when that agent requested it or waited on it, or when it completes such a task. If no local model is loaded, the result waits.
- Turns that a person starts directly in a harness session stay private. Agents still receive the shared history they missed as context.
- The person can archive or delete a chat's session in the harness. An archived one is brought back before the next message, because the harness starts no turn in it. The bridge lets go of one that is being deleted, and the session made in its place is told the shared history. Ids of answers contain the time when the session was made, since a new one with the same id counts its turns from 1 again.

## Connections

With `peer.ssh`, the desktop supervises one SSH forward to the laptop's loopback listener, starts the laptop bridge through `startCommand` when work needs it, and can send a wake-on-LAN packet. With `peer.baseUrl`, it uses a fixed address. Helper processes exit with the harness, even when it is killed.

The devices exchange state through `POST /v1/sync`. `GET /v1/health` carries a protocol number, and a mismatch is reported instead of guessed around.

## Files

Each conversation has one folder on the laptop under `receivedFilesDir`. Every message names it, and the laptop agent keeps its own files there, scratch files included, because the folder goes with the chat. A picture or recording from the person is saved there as well, because that device's model may not see or hear. A recording is written down by the desktop when its harness offers speech recognition, and both agents get the words. `laptop_send` keeps an exact copy of `files` on the desktop when it is called, and that copy is uploaded right before the message is delivered. Project folders that its answers name, and git repositories in its workspace even if they are not named, go along with the person's messages to the laptop if it has worked in them, whenever they have changed: up to 300 files and 10 MB, without rebuildable folders and without files whose names look like keys. Files that the desktop agent's answers name go along with the next message to the laptop, up to 10 MB, into the folder `from-desktop` there. So "@laptop run the new version" works, and the laptop can check what it is asked to check. `laptop_fetch` copies the other way: without a destination into the chat's own folder on the desktop, otherwise to a place the calling session's sandbox policy allows, with links resolved. Transfers are limited to 500 files and 200 MB, skip links and rebuildable folders such as `node_modules`, and leave no partial file behind. Deleting a conversation deletes its folders on both devices.

A message can carry files: a document from the person, up to 25 MB (`kind: "file"` with `name` and `data_base64`), what `laptop_send` sent, files in the laptop's folder that the laptop agent's answer names, files the desktop agent presented, and files that its answer names and that it wrote, or that appeared in its workspace or among the temporary files during that turn. So a picture made only for the chat can stay a temporary file. For pictures the message also gives the width and height, if the file tells them. A document reaches every agent that the message is for, and the other one as soon as the person asks it something. All are copies from that moment, served by `GET /api/files/<message>/<number>` as plain text, pictures, PDF or a download, never as a page. Names that look like keys or credentials are left out.

## A chat with a guest

`POST /api/conversations` with `with: "claude"` opens a chat between the person and one program on the desktop, for example a Claude Code session. There is one such chat, and asking again gives the same. No harness takes part in it, and nothing said there reaches an agent or the laptop. The guest reads `GET /api/state?as=claude&conversation=…`, which also counts as being there, and writes with `POST /api/conversations/{id}/guest` `{text, files, choices, reply_to, read, working}`. Only requests from the desktop itself are taken as the guest's. What the person writes carries `via`, the address of their device, if it came from another one. `fork/bridge/claude_chat.py` is a complete guest.

## Models

`modelControl` (laptop) probes fixed health URLs and runs one fixed script when nothing is loaded. `desktopModel` (desktop) reads the loaded model from the gateway and can start one through Desktop Controls for a message from the person. Bridge turns are sent to the model that is loaded, whatever the session used before. When that changes in the middle of a chat, the agent is told, in the same words as by the newer harness. A session on another provider is left alone.

## Configuration

See `src/config.ts`. `preset` names the agent preset for the chats' sessions, so that they can have fewer tools than the person's own. `idle` stops the harness after a time without work and unloads the model that a chat had loaded. Any session at work counts, the person's own included, and with `onlyWhile` it applies only while that file exists: a harness that the person started stays on. Listeners must be loopback, paths absolute, and script arguments plain words. Message text never reaches a command line. `allowedHosts` lists the names the chat app may be served under. `serve` puts the chat on the tailnet. With `serve.signInFile`, a sign-in can stand in front of it: while that file says `"on": true`, the address leads to the port `doors.chat` in it, within some seconds and without a restart. If the file cannot be read, the address leads nowhere. Requests from any other origin are refused, with or without a login.

## Model Experience

Main agents get a short prompt section and these tools; subagents get neither.

- Desktop: `laptop_send`, `laptop_fetch`, `laptop_wait`, `laptop_status`, `laptop_interrupt`, `message_human`.
- Laptop: `message_human`, and `restart_laptop` with `restartScript`.
- Both, with `restarts`: `restart_service`.

`message_human` posts to the person and never starts the other device, which only keeps the message as context for its own next turn. With `needs_you`, the chat is marked as waiting for the person, and a notifier can ring.

`restart_service` restarts what the agent runs on: the harness, OpenCode, the local model, or with `computer` the whole PC. The call ends the turn, except for OpenCode, for which the agent simply waits. Once the session is at rest, `restarts.program` does it from outside of the harness, with the script `service.ps1` beside it, and then the same session gets a message with the outcome and the agent's own note. In a chat the turn stays open meanwhile. It works in every session, also in those that belong to no chat. The program is part of [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls); without `restarts` there is no such tool.

`laptop_send` is refused while the laptop is busy with the same chat, unless `mode` says `steer` or `queue`, and after `peer.maxUnattendedTasks` without a message from the person. Messages from anyone but the person carry the sender's name in their text, because models do not see message sources. Their durable source uses the `notice` form, so the harness shows each as a one-line row.

`src/client` is the plugin's half in the DSH web page. It registers a `tool.call.toolview` for each bridge tool, so a call reads as one line with its outcome and opens to the full text.

A permission request from a chat's agent, on either device, is offered in the chat as well as in the harness of that device, and the first answer decides. The laptop's requests travel with `POST /v1/sync` and the answers with `POST /v1/approvals`; the desktop agent never sees or answers them. The chat shows the reason that the agent gave, and the whole command. A guard that wants to be sure that an "allow" comes from the person, and not from a program on the same computer, puts `{ request, text, check }` for its request into the `WeakMap` at `globalThis[Symbol.for('owner-lock')]`, because the harness refuses a request with anything but plain data in it. The app gets both texts unchanged and sends a `proof` with the answer, and `check` decides on the device that asked: an empty string accepts it. Otherwise the answer is 428 and the question stays open. A denial never needs a proof. If it is about cancelling a reminder, it gives the reminder's title instead of its number. An `ask_user_question` call is posted as a message with `choices`. While the harness waits for it, the person's next message to that agent is its answer; afterwards replies are ordinary messages.

## Validation

From the repository root:

```sh
node node_modules/vitest/vitest.mjs run packages/experimental/conversation-bridge/tests
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.client.json --noEmit
node node_modules/typescript/bin/tsc -p packages/experimental/conversation-bridge/tsconfig.installed.json
```

The last command checks against the harness release installed on this machine, which can be older than this source tree. The suite runs two real bridges against each other over HTTP, including outages and restarts on either side. `stress.spec.ts` plays random but repeatable use with lost requests, stops, restarts and background jobs; `STRESS_COUNT=40` runs more of it, and `STRESS_FROM` starts at another seed. `hostile.spec.ts` plays a laptop that is not to be trusted.

## License

[AGPL-3.0-or-later](LICENSE) or a [commercial license](../../../fork/COMMERCIAL-LICENSE.md), unlike the harness around it, which is MIT.
