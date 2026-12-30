# @idris/dsh-research-tools

Machine-local DSH plugin: the local research tool suite, ported from the
OpenCode plugin `~\.config\opencode\plugins\research-tools.js`.

## Tools

| tool | wraps | purpose |
| --- | --- | --- |
| `research_search` | `shared.search(args, signal)` | Asks the sources in `settings.json` (`search_order`) one after the other: Keenable, Mwmbl, Exa. Shared queue/cache across workers. The sources store the queries, so nothing private belongs in one. |
| `research_fetch` | `shared.page(url, signal)` | Read a known public URL directly — extracted text, links, JSON-LD job postings, timestamp, exact access/error category; obeys robots; shares access-block/cooldown memory. |
| `research_browser` | `shared.browser(url, signal)` | Render a JavaScript page in an invisible on-demand browser (its own Playwright browser per request; no external debug port). |
| `career_jobs` | `shared.career(args, signal)` | Workday boards/postings with correct tenant, POST pagination, `jobDescription`/`canApply`; other sites return direct HTML/JSON evidence. |
| `research_status` | `shared.status()` | Credential readiness, shared cooldown, cache size, request counters. Never returns secrets. |

All results are the engine's JSON result object (same shapes OpenCode used),
returned as a JSON string and rendered as text.

## How it is wired

- The engine lives at `~\llm-control\research\core.mjs` with its
  own `node_modules` (linkedom, playwright-core, robots-parser) and
  `settings.json` + DPAPI-encrypted Exa key. The plugin imports it lazily
  (`config.core`), so the engine stays updatable without touching the DSH
  install.
- The broker is per-process (`Symbol.for('idris.research.v1')` global), like
  the OpenCode service: every session in this DSH gateway shares one queue,
  one cache and one access-block/cooldown memory. The OpenCode process keeps
  its own separate broker (the Exa credit pool is shared across harnesses,
  but per-harness accounting).
- The `systemPrompt` contribution (name `research:policy`, order 117)
  re-reads `~\llm-control\research\guidance.txt` lazily —
  edits to the guidance apply without a restart. Two deliberate adaptations:
  the "Native websearch/webfetch have been replaced" line becomes a
  fallback note when `blockWebTools` is false, and the OpenCode
  "four-worker limit" line becomes the DSH-side "at most five concurrent
  27B workers" budget line.

## config

| key | default | meaning |
| --- | --- | --- |
| `core` | `~/llm-control/research/core.mjs`, as a file address | URL of the core module exporting `shared`. |
| `guidance` | `~/llm-control/research/guidance.txt` | Guidance text injected into the system prompt. |
| `blockWebTools` | `false` | `true` = refuse DSH's built-in `web_search`/`web_fetch` via a `tools/pre-execute` gate with OpenCode's redirect errors (the OpenCode hard-block, kept to protect the shared Exa credits from uncoordinated calls). `false` (chosen default) = built-ins stay available as a plain-HTTP fallback; the guidance says to prefer the research tools. |

## Mounting

`~/.dsh/profiles/web/cordis.patch.yml` and
`~/.dsh/profiles/headless/cordis.patch.yml`:

```yaml
- id: research-tools
  name: "@idris/dsh-research-tools"
  config:
    blockWebTools: false
```

## Caveats

- Like the removal-approvals plugin, this package lives under the DSH npm
  install's nested `node_modules` — an `npm update` of `@deepseek-ai/dsh`
  removes it. Restore the three files of this package (and the two profile
  patch entries) before booting DSH again; a missing package fails boot
  loudly.
- `research_browser` launches a local headless browser
  (Playwright + the machine's edge/msedge). First launch in a process takes
  a few extra seconds.
- Exa stops on HTTP 402, and nothing is ever bought.
