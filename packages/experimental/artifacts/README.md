# Artifacts

One place for everything a conversation has made: its files, its pictures, and the agent's browser. One button in the header of the conversation shows them and hides them again, on the desktop and on a phone.

- **Nothing to learn for the agent.** What it writes shows up by itself, also what a program or a subagent has made. No special command is needed.
- **One window.** Files open in DSH's own viewers, and one takes the place of the other. The small list at the top right has everything, the newest first, with the browser on top.
- **New things come to you, but not in your way.** On the desktop the newest result opens when the agent is done. On a phone, and whenever you are busy, there is a blue dot instead.
- **On a phone you can share or save** the file that is open.
- **Old conversations have it too.** The list covers the whole conversation, however little of it the page has loaded. What programs had made before you installed this is missing there, because nobody wrote it down.

## What is listed

A **result** is what a person would open: documents, pictures, web pages, tables, sound, films and archives, and everything that the agent has handed over with `present`. Source code, settings, and whatever lies in a hidden or temporary folder are helper files. They wait behind one line at the end, "Other files (12)". The endings are in [`src/kinds.ts`](src/kinds.ts).

| What | How it gets into the list |
| --- | --- |
| The agent writes or changes a file with DSH's own tools, or hands it over | It is in the log |
| A program makes a file | Its command, its output or the agent's words name the file, or it lies where the program ran. It counts only if the disk says that it is newer than the program |
| A subagent makes a file | The same way, and it is passed on to the conversation that you see |
| A tool returns a picture | It is in the log. Pictures of tools that only look at something, such as `browser_view`, are left out |
| The browser | It adds itself, see below |

A file that has been deleted or moved is not listed.

## When something opens by itself

At the end of the agent's turn, the newest result of that turn comes to the front. Of several files that were handed over together, it is the first one. Nothing opens when

- the screen is small or fingers are the main way to point,
- you have closed the window since the agent began,
- you look at something else in the sidebar, or write in it, or have the list open,
- it is a web page that a program or a subagent has made. DSH lets the scripts in it run, and it may come from anywhere, so you open it yourself. Nothing older opens in its place.

In all these cases there is a dot on the button. An amber dot means that the browser waits for you.

## How it works

| Part | Where |
| --- | --- |
| Folds the whole log into the session projection `artifacts` | [`src/projection.ts`](src/projection.ts) |
| Finds on the disk what programs and subagents have made, and writes it into the log as `plugin:artifacts/made` | [`src/programs.ts`](src/programs.ts), [`src/index.ts`](src/index.ts) |
| The button, the list, sharing, and a tab for pictures that are no files | [`src/client`](src/client) |

Names of files also come from web pages that an agent reads. The host only looks whether such a file exists and how old it is, and it never goes to another computer for that, also not through a link in an unpacked archive, because Windows would sign in there on its own.

Nothing is copied or sent anywhere. The page reads files through DSH's own file access. It remembers one thing on the device: for the last 200 conversations, up to when you have seen the results.

**Adding something of your own.** The page half provides the service `artifacts`. Whatever has a tab of its own in the right sidebar can be an entry of the list, as the [shared browser](../shared-browser) is:

```ts
ctx.inject(['artifacts'], (scope) => {
  scope.effect(() => scope.artifacts.add({
    kind: 'browser',                 // the kind of the tab
    icon: IconGlobeOutlineRegular,
    title: () => 'Browser',
    waiting: () => 'Waiting for you',
    state: session => observable,    // { present, waiting, detail? }
    open: (session) => { /* show the tab */ },
  }))
})
```

Both packages also work without the other one. Alone, the browser has a button of its own.

## Set it up

Build it, and copy `lib/index.js`, `lib/client.js` and `package.json` to `node_modules/@deepseek-ai/dsh-artifacts` in the folder of your profile (`~/.dsh/profiles/web`). Copy only these three: with a `node_modules` of its own the plugin gets a second copy of `dsh-session`, and then DSH does not let it write into a conversation.

```bash
cd packages/experimental/artifacts
node ../../../node_modules/tsdown/dist/run.mjs --config-loader native
```

Then add it to the profile:

```yaml
- insert:
    - id: artifacts
      name: "@deepseek-ai/dsh-artifacts"
```

It has no settings.

## Limits

- DSH's viewers work only in DSH's own tab for files. So the list is a button in the head of the window and not a strip that is always there.
- A program may make a file in a folder that neither its command nor its output nor the agent names. Such a file is not found.
- Times decide whether a program has made a file. A copy that keeps old times over an existing file of the same name is not noticed.
- The list holds the newest 200 files and 200 pictures of a conversation.
- DSH shows files up to 32 MB. Larger ones are listed, and can be shared from a phone.
- Pictures that are no files have a simple tab without zoom.
- DSH does not tell plugins which tab is in front. The page half sees it by two attributes of the sidebar's elements ([`src/client/screen.ts`](src/client/screen.ts)), so a new version of DSH may need a look there.

## License

[AGPL-3.0-or-later](LICENSE) or a [commercial license](../../../fork/COMMERCIAL-LICENSE.md), unlike the harness around it, which is MIT.
