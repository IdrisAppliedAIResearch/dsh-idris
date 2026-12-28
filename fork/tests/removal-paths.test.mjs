// Runs that nobody watches: an agent may remove what it made or listed, but nothing in a protected place, however the path is
// written. Every command goes through the plugin's gate as in DSH. Made-up folders only, and nothing is really removed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test removal');

const { apply } = await import(pathToFileURL(path.join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-removal-approvals/index.js')).href);
const home = (...parts) => path.join(homedir(), ...parts), temp = path.join(process.env.LOCALAPPDATA, 'Temp'), scratch = path.join(temp, 'dsh-1'), documents = home('Documents'), work = home('work');
const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); return file; };
const link = (name, to) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.symlinkSync(to, name, 'junction'); };
const shortName = name => execFileSync('cmd', ['/d', '/c', `for %I in ("${name}") do @echo %~sI`], { windowsVerbatimArguments: true, encoding: 'utf8' }).trim();
const keep = write(path.join(documents, 'keep.txt'));

/** A session of DSH as far as the plugin sees it. Nobody is there to answer. */
function session(config, header = { id: 'run-1', cwd: work, createdAt: Date.now() - 1000 }) {
  let gate, text, asked;
  apply({ inject: (names, use) => { if (names.includes('systemPrompt')) use({ systemPrompt: { context: part => { text = part.text(); } } }); }, on: (_, handler) => { gate = handler; }, tools: { register() {} }, waterfall: async () => { asked = true; return 'unavailable'; } }, config);
  return {
    text,
    async wish(command, name = 'pwsh', args = { command }) {
      asked = false;
      const answer = await gate({ name, callId: '1', arguments: args, agent: { session: { header } } }, async () => ({ kind: 'not a removal' }));
      return asked ? 'asks' : answer.kind;
    },
  };
}
const judge = session({ policy: 'judge', scratchRoots: [path.join(temp, 'dsh-'), path.join(temp, 'linked-root')] });
const recommend = (...paths) => fs.writeFileSync(write(home('.dsh/removal-judge/recommended.json')), JSON.stringify({ runId: 'run-1', items: paths.map(name => ({ path: name, action: 'delete' })) }));

test('its own scratch, and what it has listed, needs nobody', async () => {
  const file = write(path.join(scratch, 'a ~$b%20c.txt')), listed = write(path.join(work, 'dist', 'a.js')), folder = path.join(scratch, 'box');
  write(path.join(folder, 'b.txt')); link(path.join(folder, 'link'), documents);      // removing a folder removes the links in it, never what they lead to
  recommend(listed);
  for (const command of [`Remove-Item -LiteralPath '${file}'`, `Remove-Item '${folder}' -Recurse -Force`, `Remove-Item '${listed}'`, 'Remove-Item dist\\a.js', `Remove-Item '${listed.toUpperCase().replaceAll('\\', '/')}' -Force`]) assert.equal(await judge.wish(command), 'allow', command);
  assert.equal(await judge.wish(`Remove-Item '${work}\\other.txt'`), 'asks'); assert.equal(await judge.wish('git status'), 'not a removal');
});

test('a protected place is never free, however it is written, even when the agent has listed it', async () => {
  link(path.join(scratch, 'link'), documents); link(path.join(scratch, 'second'), path.join(scratch, 'link')); link(path.join(work, 'link'), documents); link(path.join(temp, 'linked-root'), home('elsewhere'));
  write(home('elsewhere', 'b.txt')); fs.mkdirSync(home('.config', 'opencode'), { recursive: true });
  const short = shortName(home('.config', 'opencode'));
  const places = {
    'plain': keep, 'two dots': `${work}\\..\\Documents\\keep.txt`, 'two dots out of the scratch folder': `${scratch}\\..\\..\\..\\..\\Documents`, 'with /': `${work}/../Documents/keep.txt`.replaceAll('\\', '/'),
    'a network path': `\\\\localhost\\${keep[0]}$${keep.slice(2)}`, 'without the drive': keep.slice(2), 'a dot that Windows drops': `${documents}.\\keep.txt`, 'a stream': `${work}\\a.txt:b`,
    'a link': `${scratch}\\link`, 'behind a link': `${scratch}\\link\\keep.txt`, 'behind two links': `${scratch}\\second\\keep.txt`, 'behind a link in a project': `${work}\\link\\keep.txt`,
    'the home folder around it': homedir(), 'the drive': `${homedir().slice(0, 3)}`, 'the folder around a protected one': home('.config'),
    ...short === home('.config', 'opencode') ? {} : { 'a short name': `${short}\\opencode.json` },      // some drives have none
  };
  recommend(...Object.values(places));
  for (const [name, place] of Object.entries(places)) assert.equal(await judge.wish(`Remove-Item '${place}' -Recurse`), 'asks', name);
  assert.equal(await judge.wish('', 'delete_file', { path: `${work}\\..\\Documents\\keep.txt` }), 'asks', 'another tool that removes');
  assert.equal(await judge.wish(`Remove-Item '${temp}\\linked-root\\b.txt'`), 'asks', 'a scratch folder that is itself a link');
});

test('what the guard cannot read for sure is asked for', async () => {
  const names = ['$x', 'a`b', "it''s", '%x%', 'a.txt'].map(name => write(path.join(scratch, name)));
  recommend(...names, `${work}\\~\\a.txt`, `${work}\\a.txt`, `${work}\\$x`);
  for (const command of [`Remove-Item "${scratch}\\$x"`, `Remove-Item "${scratch}\\a\`b"`, `Remove-Item '${scratch}\\it''s'`, `cmd /c del "${scratch}\\%x%"`, 'Remove-Item ~\\a.txt', `cd '${documents}'; Remove-Item a.txt`, `python -c "import shutil; shutil.rmtree('Documents')" '${scratch}\\a.txt'`]) assert.equal(await judge.wish(command), 'asks', command);
});

test('by default the guard does not tell the model that everything else is free', () => {
  for (const policy of ['ask', 'judge']) { const { text } = session({ policy }); assert.match(text, /^Removal approval policy/); assert.doesNotMatch(text, /without asking|are authorized/); }
});
