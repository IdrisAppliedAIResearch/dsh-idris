// What the question shows is what goes: nothing in it may be invisible, and a path that is not written in full belongs to the
// folder in which the agent works now, not to the one its session began in. Made-up folders only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test removal');

const { apply } = await import(pathToFileURL(path.join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-removal-approvals/index.js')).href);
const began = path.join(homedir(), 'began here'), now = path.join(homedir(), 'works here');
const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); return file; };

/** A session of DSH as far as the plugin sees it. The person says yes to everything. */
function session(policy = 'ask') {
  const tools = {}, asked = [];
  let gate;
  apply({ inject() {}, on: (_, handler) => { gate = handler; }, tools: { register: tool => { tools[tool.name] = tool; } }, waterfall: async () => { asked.push(1); return 'allowed-once'; } }, { policy });
  const agent = { session: { header: { id: 'run-1', cwd: began, createdAt: Date.now() - 1000 }, snapshotEvents: () => [{ type: 'working-directory/change', data: { cwd: now } }] } };
  return {
    asked,
    remove: (command, reason = 'An old file.') => tools.approved_removal.execute({ command, reason }, { agent, arguments: { command, reason }, signal: new AbortController().signal }),
    plain: command => gate({ name: 'pwsh', callId: '1', arguments: { command }, agent }, async () => ({ kind: 'not a removal' })),
  };
}

test('a command or a reason that hides something is refused, and nobody is asked', async () => {
  const { asked, remove, plain } = session();
  for (const [what, sign] of Object.entries({ 'turns the reading direction around': '\u202e', 'has no width': '\u200b', 'looks like a space': '\u00a0', 'begins a line': '\u2028' })) {
    await assert.rejects(remove(`Remove-Item 'C:\\Work\\a${sign}b.txt'`), /contains hidden characters \(U\+/, what);
    await assert.rejects(remove("Remove-Item 'C:\\Work\\a.txt'", `An old${sign} file.`), /contains hidden characters/, `${what}, in the reason`);
    const { kind, reason } = await plain(`Remove-Item 'C:\\Work\\a${sign}b.txt'`); assert.equal(kind, 'deny', what); assert.match(reason, /contains hidden characters/, what);
  }
  assert.deepEqual(asked, []);
  assert.equal((await plain("Remove-Item 'C:\\Work\\Größe 日本 👨‍👩‍👧.txt'")).kind, 'allow', 'letters of any language, and whole emoji'); assert.equal(asked.length, 1);
});

test('a path that is not written in full is removed where the agent works now, and nowhere else', async () => {
  const there = [began, now].map(folder => write(path.join(folder, 'old.txt')));
  await session().remove('Remove-Item old.txt');
  assert.deepEqual(there.map(file => fs.existsSync(file)), [true, false]);
});

test('in a run that nobody watches, a listed file is free only in the folder that is meant', async () => {
  const list = (...files) => fs.writeFileSync(write(path.join(homedir(), '.dsh/removal-judge/recommended.json')), JSON.stringify({ runId: 'run-1', items: files.map(file => ({ path: file, action: 'delete' })) }));
  const judge = session('judge');
  list(write(path.join(began, 'a.txt'))); await judge.plain('Remove-Item a.txt'); assert.equal(judge.asked.length, 1, 'the listed one is in another folder');
  list(write(path.join(now, 'a.txt'))); await judge.plain('Remove-Item a.txt'); assert.equal(judge.asked.length, 1, 'this one is listed');
});
