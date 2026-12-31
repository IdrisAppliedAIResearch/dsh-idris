# Shared browser

The agent's browser as a live tab in DSH. You watch the agent work in a page, and you click, scroll and type in the same page yourself, on the desktop or on a phone.

- **No modes.** Nobody takes control and nothing is paused. What you do happens at once, and the agent is told about it with its next look at the page ("clicked “Accept all”, typed into “Email”").
- **When the agent cannot get any further**, whatever the reason, it calls `browser_wait` and says what it needs. You do it in the page, and it goes on by itself a moment later. *Continue* only saves that moment.
- **Nothing is kept.** Every conversation has an empty browser of its own. Cookies and sign-ins are gone when the conversation is deleted, when you choose *Close browser*, or after two hours without use.
- **What you type stays yours.** It is passed on to the page and forgotten. Passwords, one-time codes and card numbers are kept from the agent: in the text it reads "filled in, kept from you", and in a picture they are covered, also where the page repeats them. Such fields are recognised by their type, by what the site says about them, by their label in several languages, and as rows of small boxes. That is recognition, not proof: a field with a very odd label can slip through.
- **Text first, a look when needed.** The agent works with the page's text and gets only what has changed after each step. When that is not enough, it looks at the page with `browser_view`. You find the picture in the chat, behind "Looked at the page". The agent has it for one step only, then a line of text takes its place. Pictures of yours are never removed.
- **What sends, buys, pays or deletes asks you first**, however the site has built the button, and the card names the real site and where the data goes.

## How it works

```
agent ── browser_* tools ──┐
                           ├── one Chromium page on the PC ── pictures ──> tab in DSH
you ──── taps, keys ───────┘
```

| Part | Where |
| --- | --- |
| Browser, its rules, live pictures and input | the tools of [`dsh-browser-tools`](../../../fork/plugins/dsh-browser-tools), which provide the service `agentBrowser` |
| One WebSocket per open tab, behind DSH's own sign-in | `src/index.ts` here |
| The tab, the rows in the chat | `src/client` here |
| The messages between them | [`src/protocol.ts`](src/protocol.ts) |

The PC sends the next picture only when the last one is on the screen, so a slow connection gets fewer pictures and never a queue of old ones. A page that stands still costs nothing. The page takes the size of the device that was used last, so it comes in its phone layout on a phone, and websites with a dark look show it where DSH is dark.

## Set it up

Build it, and copy `lib/index.js`, `lib/client.js` and `package.json` to `node_modules/@deepseek-ai/dsh-shared-browser` in the folder of your profile (`~/.dsh/profiles/web`). It needs the engine of [opencode-toolkit](https://github.com/IdrisAppliedAIResearch/opencode-toolkit), as the browser tools do.

```bash
cd packages/experimental/shared-browser
node ../../../node_modules/tsdown/dist/run.mjs --config-loader native
```

Then add it to the profile, after the browser tools:

```yaml
- insert:
    - id: shared-browser
      name: "@deepseek-ai/dsh-shared-browser"
```

It has no settings of its own. One of the browser tools matters here: `research`, the module that answers words in the address line, because the large search engines turn such a browser away.

**Being called.** When an agent waits and nobody looks, `ctx.agentBrowser.waiting()` says so: `[{ session, parent, reason, since }]`. The [conversation bridge](../conversation-bridge) shows it as `presence.<device>.browser`, where a notifier can read it. `?browser=<session>` in DSH's address leads straight to that browser, for a subagent together with `&parent=<the session it belongs to>`.

## Limits

- Only public web pages open, nothing on the PC itself or in your own network. The browser has no way out of its own: everything goes through a small proxy in the engine, which looks up every name itself and connects only to the address that it has checked. A site on the deny list stays closed to agents until you open it yourself, and then only in that conversation.
- No sound, no downloads. Files can be uploaded, 48 MB at once.
- Some sites do not let an automated browser in. This one does not pretend to be anything else. The tab says so and opens the page in your own browser, and the agent is told to look elsewhere.

## License

[AGPL-3.0-or-later](LICENSE) or a [commercial license](../../../fork/COMMERCIAL-LICENSE.md), unlike the harness around it, which is MIT.
