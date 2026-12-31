# dsh-idris

An **unofficial fork** of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), made by Idris Applied AI Research for its own computers. DeepSeek did not make, check or endorse it. The harness is the work of its authors: their README is [here](../README.md), and their [brand guidelines](../BRAND_GUIDELINES.md) apply to its name and logo. This page covers only what we changed and added.

| Branch | What it is |
| --- | --- |
| `idris` | The newer work, on upstream of 23 October 2026: the shared chat, our plugins, and the set-up for two computers. |
| `idris-0.2.1-rc.4` | Our features on release 0.2.1-rc.4, to build a harness and install it. |

## What we added

- **[fork](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/fork)**: plugins for running DSH with local models (guarded removals, a safe browser, research, dictation, work for several local agents), skills, and everything that puts one agent on a desktop and one on a laptop into the same chat. It includes a [guide for bringing another device on board](https://github.com/IdrisAppliedAIResearch/dsh-idris/blob/idris/fork/bridge/playbook/README.md).
- **[shared-browser](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/packages/experimental/shared-browser)**: the agent's browser as a live tab in DSH. You watch it work, and click, scroll and type in the same page yourself, on the desktop or on a phone. When it cannot get any further, for example at a sign-in, it asks you and goes on by itself afterwards.
- **[artifacts](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/packages/experimental/artifacts)**: one button and one list for everything a chat has made: files, pictures and the browser, also what programs and subagents have made. New results open by themselves on the desktop, and on a phone you can share them.
- **[conversation-bridge](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/packages/experimental/conversation-bridge)**: the plugin behind that chat. Its app is [agent-group-chat](https://github.com/IdrisAppliedAIResearch/agent-group-chat). It also has a chat for you and Claude Code alone, and a tool with which an agent restarts what it runs on and goes on afterwards.

A local model at work, with [artifacts](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/packages/experimental/artifacts) and [shared-browser](https://github.com/IdrisAppliedAIResearch/dsh-idris/tree/idris/packages/experimental/shared-browser), on the desktop and on a phone:

<img src="https://raw.githubusercontent.com/IdrisAppliedAIResearch/dsh-idris/idris/fork/demo/artifacts-desktop.gif" alt="A chat on the desktop: the agent draws an invitation, which opens by itself, writes a shopping list, and looks up a recipe in the browser. One list shows all three." width="70%"> <img src="https://raw.githubusercontent.com/IdrisAppliedAIResearch/dsh-idris/idris/fork/demo/artifacts-phone.gif" alt="The same on a phone: a blue dot says that something is new, and a tap opens the invitation and then the shopping list." width="26%">

## Before you use it

**The shared chat gives away control.** Everyone who can write in it can act on the laptop: as published, the agent there has administrator rights and asks only before it deletes something. DSH's address for the phone signs in on behalf of whoever reaches it. So keep both in a private network, and leave the chat's login on unless only your own devices are there. How to change this is under [Security](https://github.com/IdrisAppliedAIResearch/dsh-idris/blob/idris/fork/README.md#security).

**Have you set it up from the tag `idris-v1.1.0`, or before 28 December 2026?** Then take the new version on both computers. In the old one, every program on the desktop could run commands on the laptop through the chat's address: they needed an approval, but it could give that itself.

## What we changed in the harness

| | `idris` | `idris-0.2.1-rc.4` |
| --- | :-: | :-: |
| **Context meter** counts pictures at what each vision model really charges | ✓ | ✓ |
| **Model picker** hides subagent variants and stays readable on iOS | ✓ | ✓ |
| **Session header** without the folder button and the export menu | ✓ | ✓ |
| **Dark start page** from the first paint, and compaction with fixed headroom | ✓ | ✓ |
| **Attention:** title, sound and notification while the agent waits for you | | ✓ |
| **Sessions** can be deleted, and rewound to an earlier message | | ✓ |
| **Phone:** fits the screen, installs on the home screen, sidebar floats when there is no room | | ✓ |
| **Markdown:** prices with `$` stay text, wide formulas scroll by themselves | | ✓ |

## Work on it

```bash
corepack enable && pnpm install --ignore-scripts
git config core.hooksPath fork/hooks
node node_modules/vitest/vitest.mjs run packages/experimental/conversation-bridge/tests packages/experimental/shared-browser/tests packages/experimental/artifacts/tests
```

- One branch per subject, small commits that say why, then merge into `idris`. Upstream's rules are in [AGENTS.md](../AGENTS.md). Our own things stay in `fork`, so that upstream's updates stay easy.
- Before every commit, `fork/check-private.mjs` looks for secrets and private details in what you add. Your own names and hosts go into a file called `.private-words`, one per line, here or in a folder above. Never skip the check.
- GitHub runs every test that we added or changed, see [fork.yml](workflows/fork.yml). DeepSeek's own workflows are taken out, so that none of them can ever run here. If a rebase stops at one of them, `git rm` it and go on.
- Tag what works: `git tag -a idris-v1.1.0 -m "What is new"`.

**A new upstream release** gets a new branch, so the old one stays as the way back:

```bash
git remote add upstream https://github.com/deepseek-ai/deepseek-harness.git     # once
git fetch upstream --tags
git switch -c idris-0.3.0 idris-0.2.1-rc.4
git rebase --onto dsh-v0.3.0 dsh-v0.2.1-rc.4
```

**Into the installed harness,** from the branch of its release: copy `fork/settings.example.json` to `fork/settings.json` and enter where npm keeps `@deepseek-ai/dsh`. Build with `pnpm run build:lib && pnpm run build:web`, then:

```bash
node fork/release.mjs          # says what would change
node fork/release.mjs apply    # copies it, and keeps what it replaces
node fork/release.mjs back     # undoes the last release
```

It needs a commit for everything it installs, and never restarts anything. The same command on `idris` installs the plugins, skills and the bridge. **A bare `npm install -g` of DSH deletes all of that again,** the removal guard among them: copy its folder aside first, and release before an agent runs.

## License

**DSH, and our changes in its files,** are under the [MIT license](../LICENSE) of their authors, so that our changes can go back there. The dictation plugin in `fork/plugins/dsh-stt-whisper` is mostly their code and MIT as well.

**Our own part,** the folders `fork`, `packages/experimental/conversation-bridge`, `packages/experimental/shared-browser` and `packages/experimental/artifacts`, is **dual licensed** by Idris Applied AI Research:

- [AGPL-3.0-or-later](../fork/LICENSE): free, for everyone. If others use your version, also over a network, they must be able to get its source.
- A [commercial license](../fork/COMMERCIAL-LICENSE.md), if you want to keep your changes private: write to [idrisappliedairesearch@gmail.com](mailto:idrisappliedairesearch@gmail.com).

Pull requests to our own part need a short [agreement](CONTRIBUTING.md#contributor-agreement), so that both licenses can cover them.

These three packages carry the scope `@deepseek-ai` because the workspace they are built in requires that. They are not published, and not DeepSeek's.
