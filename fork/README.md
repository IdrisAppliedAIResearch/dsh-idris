# Our plugins, and one chat for two computers

What we run next to DSH: plugins for local models on a Windows PC, skills, and everything that lets the agent on a desktop work together with one on a laptop. It is independent of the harness's own code around it.

| Plugin | What it does |
| --- | --- |
| `dsh-removal-approvals` | Nothing is deleted before you agree, one target at a time. Subagents and teammates ask nothing: they list what is left over, and the main agent asks you at the end. In runs that nobody watches, an agent may delete only what it made itself, and lists the rest for you. |
| `dsh-browser-tools` | A browser of its own for the agent, with a policy, your consent for anything that changes something, and a journal. With [shared-browser](../packages/experimental/shared-browser) you see it live in DSH and use it together. |
| `dsh-research-tools` | Search, read and render public pages through one shared queue that respects `robots.txt` and blocked pages. |
| `dsh-delegate-muse` | Gives up to five tasks at once to workers on one local model, and puts the model back afterwards. |
| `dsh-stt-whisper` | Dictation with Whisper on the CPU, so the GPU stays free for the model. |
| `dsh-image-pricing` | Counts pictures at what each local model really charges, so that compaction comes in time. |
| `dsh-parent-model` | Tells a model which model it is, so that `AGENTS.md` can have a section for each. |
| `dsh-teammate-ceiling` | Keeps teammates in a smaller context window than their lead. |

| Folder | Goes to | Contents |
| --- | --- | --- |
| `plugins`, `profile-plugins` | the installed DSH, its profiles | One package per plugin |
| `skills` | `~/.dsh/skills` | Scheduled tasks, software updates, a test window with the whole GPU, changing the phone page |
| `bridge` | `~/agent-channel` | The shared chat: [how it works](bridge/HARNESS-BRIDGE.md), its settings, the laptop's side, deployment |
| `examples` | | Profiles that use the plugins |

Some parts of `bridge` are worth a look of their own:

- **[Talk with Claude Code from your phone](bridge/claude_chat.py):** the chat app also has a chat between you and one Claude Code session on the desktop, which works without the laptop and without a model of your own. Tell a session to read `claude_chat.py` and to stay in touch there. It waits in the background, and each message of yours wakes it. The two agents see nothing of that chat.
- **Agents restart what they run on:** with the tool `restart_service`, an agent has DSH, OpenCode, its model or the whole PC restarted and goes on in the same session, instead of waiting for somebody to write "continue". It needs the folder `app/restart` of [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls). Without that, leave `restarts` out of [desktop-bridge.yml](bridge/desktop-bridge.yml).
- **[Bring another device on board](bridge/playbook/README.md):** the steps, the measurements, the tests and the pitfalls, with the scripts that were used.
- **[Test the two agents together](bridge/scenarios):** a bench that holds more than 100 made-up conversations with them, the way a person would, and records what both did. In some of them a local model plays the person. It allows removals by itself, but only in its own test folders. `python bench.py` explains itself. It needs both computers.

## Set it up

You need Windows, [Node.js](https://nodejs.org) 24 and DSH 0.2.1-rc.4.

1. Copy `settings.example.json` to `settings.json` and fill it in. `live` says where each part goes; leave one empty to skip it. `fill` has the values that stand as `__NAME__` in texts and scripts. Git ignores the file.
2. In the folder above, run `node fork/release.mjs`. It says what would change; with `apply` it copies everything, and keeps what it replaces.
3. The browser and the research plugin use the tools of [opencode-toolkit](https://github.com/IdrisAppliedAIResearch/opencode-toolkit). Set them up as its readme says; if you do not use OpenCode, give it only the folder for `tools`.
4. Add the plugins you want to your profile, as in [examples](examples), and restart DSH.

Three plugins have tables with model names (`dsh-image-pricing`, `dsh-parent-model`, `dsh-teammate-ceiling`). Put yours in. `dsh-delegate-muse` changes the settings of a local model server and restarts it through [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls); leave its entry out if you have neither. The skills for software updates and the GPU test window name the scripts that start and stop our models, which are not published. Put yours in. **Never update DSH with a bare `npm install -g`:** npm deletes everything that was put into its folder, the removal guard among them. Copy the folder aside first, release again before an agent runs, and then check what the skill [software-update](skills/software-update/SKILL.md) lists.

## Work on it

```bash
cd fork
npm install --ignore-scripts
npm test            # about 15 seconds
```

The tests install everything into a made-up home folder first, so they test what you will run. They use the tools at the version in `tools.json` and tell you when `opencode-toolkit` has changed them since.

Nothing of one PC belongs in a file: use `homedir()` in code, and `__NAME__` with an entry in both settings files elsewhere. A guard must fail closed: when it cannot tell, it refuses.

## Security

- **The guards are not walls.** The removal check recognises the usual commands and looks at where a path really leads. An agent that can run any command can still find a way around it. Keep backups.
- **A yes that needs you:** with [owner-lock](https://github.com/IdrisAppliedAIResearch/owner-lock), the removal guard takes a yes only with your Face ID or password, and DSH's own questions need it as well.
- **`WORK_WITHOUT_ASKING`** in `settings.json` is `false`. With `true`, the removal plugin also tells the model that it needs no permission for anything but removals.
- **Everyone who can write in the shared chat can act on the laptop as its administrator.** As published, the agent there may do everything, because it is meant to maintain the laptop. It asks only before it deletes something, and whoever can write in the chat can answer that, too. If you do not want that, leave out `DSH_PERMISSION_MODE` in [step 8](bridge/playbook/README.md#step-8-the-chat) of the set-up. Keep the chat in your private network, never on the internet.
- **Leave the chat's login on,** unless only your own devices are in that network. It asks for the text in `~/agent-channel/ui.token`; put a long random one there. Only a file `no-auth` next to it that contains `1` turns the login off.
- **In the chat with Claude, every program on the desktop can write,** in your name or in Claude's. `claude_chat.py` tells the session when something did not come from your phone; what it may do without asking is up to that session's own permissions.
- **DSH's address for the phone signs in by itself.** Whoever reaches it, through [desktop-controls](https://github.com/IdrisAppliedAIResearch/desktop-controls), works as you on that computer. Private network only.
- **Leave DSH's *Developer tools* off** (under *Plugins*, *Experimental plugins*). They open a port on the computer, and whatever connects to it can run code inside DSH, without signing in. An agent could leave its sandbox that way, and get past every guard.
- **The browser** reaches only public addresses, and never types a password: with [shared-browser](../packages/experimental/shared-browser) you sign in yourself in the same page. What you type in fields for passwords, codes and card numbers is kept from the agent, as far as such fields can be recognised. Text from a page is marked as data, but a model can still be misled by it.

Please report a security problem privately, under *Security* → *Report a vulnerability*.

## License

**Dual licensed** by Idris Applied AI Research:

- [AGPL-3.0-or-later](LICENSE): free, for everyone. If others use your version, also over a network, they must be able to get its source.
- A [commercial license](COMMERCIAL-LICENSE.md), if you want to keep your changes private: write to [idrisappliedairesearch@gmail.com](mailto:idrisappliedairesearch@gmail.com).

Pull requests need a short [agreement](../.github/CONTRIBUTING.md#contributor-agreement), so that both licenses can cover them. `plugins/dsh-stt-whisper` is mostly DeepSeek's code and stays under the [MIT license](plugins/dsh-stt-whisper/LICENSE). What `npm` and `bridge/laptop/agent-tools/install.ps1` download keeps its own licenses.
