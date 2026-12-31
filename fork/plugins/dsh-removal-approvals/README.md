# @idris/dsh-removal-approvals (machine-local)

A DSH plugin porting the OpenCode **removal-approvals** feature
(`~\.config\opencode\plugins\removal-approvals.js`) to the
DeepSeek Harness. The policy is the same as on OpenCode: **any
removal/deletion must be approved by the user manually, one target at a time**.

## How it works

| OpenCode concept | DSH primitive |
|---|---|
| `permission.deletion: "ask"` (its own key, beside the general one) | plugin config `policy` (`ask` default / `never` / `off` / `judge`) — independent of the session's general approval policy |
| `tool.execute.before` guard (throws on any data-removing tool call) | `tools/pre-execute` waterfall gate: detected removals return `deny` (policy `never`), a bundled-command violation, or dispatch the approval channel |
| `context.ask({permission: "deletion"})` | the `approval/request` waterfall — the same channel sandbox-escalation asks use, so the existing approval card in the DSH web GUI answers it |
| `experimental.chat.system.transform` policy text | `systemPrompt` context contribution `removal:policy` (order 116, right after the approval-policy snapshot) |
| `approved_removal` tool (validate one target → ask → execute that exact PowerShell command once) | same tool, registered with `ctx.tools.register(defineTool(...))` |
| `continue_loop_on_deny` | the deny reason texts: leave the target untouched, never retry through another tool, continue the remaining authorized work, report the step as blocked |

### Policy values

- `ask` (default): every detected removal pauses for a one-shot user approval
  before executing. The approval card shows the tool name and the exact
  command (or the `approved_removal` reason + command). No answerer available
  (headless, client not connected) → the request fails closed and the removal
  is denied.
- `never`: removals are rejected without prompting (fail-closed stance for
  unattended runs).
- `off`: the gate is disabled and commands run ungated. The explicit
  `approved_removal` tool still asks — its contract is to ask.
- `judge`: pure-code verdicts (no model call). An `AUTO` must also hold for
  where the target really is; that check can only turn it into a `REVIEW`.
  - `AUTO` (executes with no human) applies only to the run's own scratch:
    a target the task's recommend-cleanup list marks `delete` — the main
    agent writes `~\.dsh\removal-judge\recommended.json` as
    `{ "runId": <its own session id>, "items": [ { "path", "action" } ] }`,
    and a mismatched or missing `runId` is treated as an empty list (another
    session's list can never AUTO this run's paths) — or a target inside a
    configured scratch root that this run created (birthtime within the run
    start + 5 min skew).
  - `REVIEW` is everything else (default-deny): interactively it escalates
    to the existing approval channel (the same waterfall as `ask`); in an
    unattended run the target is LEFT UNTOUCHED and appended to the
    pending-review log (`~\.dsh\removal-judge\pending.jsonl`), so the task
    completes without stalling — report those items in the cleanup line.
  - The protected wall is absolute: a target under a protected prefix
    (user data, repos, DSH/OpenCode state dirs) or with a protected
    extension (.db/.sql/.xlsx/.docx/.pdf, model files) is never AUTO,
    before or after any upgrade, however its path is written (`..`, short
    names, links, network paths). Neither is a folder that contains a
    protected one. The built-in floor lives in CODE (this
    package) so a config mistake can only extend the wall; the profile
    patch's lists add machine-specific entries and survive an npm update.
  - A subagent is never AUTO, also with `subagentPolicy: ask`: that makes it
    a REVIEW.
  - Config keys (judge only, all optional): `protectedPrefixes`,
    `protectedExtensions`, `scratchRoots`, `llmUpgrade`
    (stub, off by default; the wall is re-checked after any upgrade).

### Subagents and teammates

With `ask` and `judge`, a subagent or a teammate of Agent Teams removes nothing
and asks nobody. Nobody has its chat open, so a question in it would leave it
standing, and with it everybody who waits for it. DSH refuses their other
questions as well (permissions, `ask_user_question`).

- `approved_removal` is not among their tools, and a removal command is refused
  at once.
- They are told to end their work with a list of what they leave behind: full
  paths, each with delete, keep or unsure.
- The main agent is told to settle these lists as its last step. Its questions
  come in the chat that the person reads.

`subagentPolicy: ask` lets them ask in their own chat instead.

### What is detected

Best-effort, same stance as the OpenCode original ("a guard, not a shell
sandbox"):

- any tool whose name carries `delete/remove/trash/purge/uninstall`
  (e.g. `schedule_delete`);
- `pwsh`/`bash` commands containing removal verbs or patterns:
  `Remove-Item`/`Remove-ItemProperty`/`Clear-RecycleBin`/`rm`/`rmdir`/`rd`/`del`/`erase`/`unlink`,
  Python `shutil.rmtree`/`os.remove|unlink|rmdir`, `fs.rm|unlink|rmdir`,
  `[File|Directory]::Delete`, `git rm|clean|reset --hard|branch -d/-D`,
  `npm|pip|winget|choco uninstall|remove`, SQL `DELETE FROM|DROP|TRUNCATE`,
  HTTP `DELETE` requests;
- the `approved_removal` tool self-gates in `execute()` (the pre-execute gate
  skips it to avoid a double ask).

### The single-target rule

Before any approval prompt, bundled commands are rejected: multiple deletion
statements in one command, multiple targets in one `Remove-Item`, or a
wildcard/glob target. One call removes exactly one file, or one folder with
`-Recurse`. The rejection tells the model to split the removal into separate
one-target commands.

## Mounting

Mounted per profile (each profile's own `cordis.patch.yml`, so each profile
keeps its own policy):

```yaml
- id: removal-approvals
  name: "@idris/dsh-removal-approvals"
  config:
    policy: ask
```

For example `policy: ask` in `~/.dsh/profiles/web/cordis.patch.yml`, and
`policy: judge` in `~/.dsh/profiles/headless/cordis.patch.yml`, with the
protected and scratch folders of the machine. For unattended/headless
scratch cleanup, use `policy: judge` in the headless layer: it AUTO-deletes
the run's own fresh scratch with no human and REVIEWs (leaves untouched +
logs) everything else, so scheduled runs never stall on a missing answerer.
Do NOT use `policy: off` for scratch cleanup — off disables the gate
entirely (ungated), which is the pre-judge footgun the `judge` policy
replaced.

Disable a profile's gate without editing the package: add `disabled: true` to
the entry (or set `config: {policy: off}`).

## Installation & durability

Placed at `~\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@idris\dsh-removal-approvals\`
(resolves next to the DSH runtime packages, zero extra dependencies).

**Caveat (same as the other local node_modules patches on this machine):** an
`npm update -g @deepseek-ai/dsh` (or reinstall) removes this directory.
Re-create it from this file set and keep the profile patch entries — the
entries alone are harmless without the package only while the loader can
still resolve the name; a missing package fails the boot loudly, so restore
the directory before starting DSH after an npm update. Upstreaming
candidate: `packages/` in the deepseek-harness repo.

## Testing

Pure logic (single-target validation, detection) is exported for tests:

```js
import { detectsRemoval, removalViolation } from "@idris/dsh-removal-approvals";
```

Live E2E: in a DSH web session, run a detected removal (e.g.
`pwsh: Remove-Item <one scratch file>`) — the pre-execute gate dispatches the
approval channel; the approval card in the web GUI shows the command; approve
to execute it exactly once, reject to leave the target untouched.
