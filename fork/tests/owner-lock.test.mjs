// The guard and a lock that wants to know who said yes. The lock's program is a stand-in; nothing outside the made-up home is touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test owner-lock');

const plugin = pathToFileURL(path.join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-removal-approvals/index.js')).href;
const lock = path.join(process.env.LOCALAPPDATA, 'owner-lock'), command = "Remove-Item -LiteralPath 'C:\\Users\\you\\old.txt'";
const write = (name, text) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, text); };
const turn = on => write(path.join(lock, 'live', 'live.json'), on);
/** Answers as the lock does, and keeps what the guard told it: the whole call, from which the lock makes what the person sees. */
const standIn = answer => write(path.join(lock, 'app', 'lib', 'guard.mjs'), `export class OwnerGuard { async question(request, call, ask) { globalThis.told = call; const said = await ask(request); return ${JSON.stringify(answer)} ?? said; } }`);
let runs = 0;

/** DSH as far as the plugin sees it. The person says yes to everything, and nothing is really removed. */
async function session(policy = 'ask') {
  const { apply } = await import(`${plugin}?${++runs}`), asked = [], tools = {}, clean = [];
  const own = { request: async request => { asked.push(request.toolName); return 'allowed-once'; } }, before = own.request;
  let gate;
  apply({
    inject: (names, use) => { if (names.includes('systemPrompt')) use({ systemPrompt: { context() {} } }); if (names.includes('approval')) use({ approval: own, effect: start => { clean.push(start()); } }); },
    on: (_, handler) => { gate = handler; }, tools: { register: tool => { tools[tool.name] = tool; } },
    waterfall: async (_target, _name, request) => { asked.push(request.toolName); return 'allowed-once'; },
  }, { policy });
  const agent = { session: { header: { id: 'run-1', cwd: homedir(), createdAt: Date.now() }, snapshotEvents: () => [{ type: 'tool/call', data: { callId: 'own', arguments: JSON.stringify({ command: 'Copy-Item a D:\\b' }) } }] } };
  return {
    asked, own, tool: tools.approved_removal, agent, end: () => { for (const undo of clean) undo(); return own.request === before; },
    wish: async () => (await gate({ name: 'pwsh', callId: '1', arguments: { command }, agent }, async () => ({ kind: 'not a removal' }))),
  };
}

beforeEach(() => { fs.rmSync(lock, { recursive: true, force: true }); });
after(() => { fs.rmSync(lock, { recursive: true, force: true }); });      // the other tests share this home

test('not installed, or switched off: a yes is a yes, as always', async () => {
  for (const text of [undefined, '{"on": false}']) {
    if (text) turn(text);
    const dsh = await session();
    assert.equal((await dsh.wish()).kind, 'allow'); assert.deepEqual(dsh.asked, ['pwsh']);
    assert.equal(await dsh.own.request({ toolName: 'pwsh', agent: dsh.agent, callId: 'own' }), 'allowed-once');
  }
});

test('switched on, but its program is missing, or the switch cannot be read: nobody is asked, and it means no', async () => {
  for (const text of ['{"on": true}', '{"on": tr', '']) {
    turn(text);
    for (const policy of ['ask', 'judge']) {
      const dsh = await session(policy), { kind, reason } = await dsh.wish();
      assert.equal(kind, 'deny', text); assert.match(reason, /nobody confirmed that/); assert.deepEqual(dsh.asked, [], text);
    }
  }
});

test('switched on: only what the lock confirms goes, and it hears the exact command', async () => {
  turn('{"on": true}'); standIn('unproven');
  const dsh = await session();
  assert.equal((await dsh.wish()).kind, 'deny'); assert.deepEqual(globalThis.told, { command }); assert.deepEqual(dsh.asked, ['pwsh']);
  await assert.rejects(dsh.tool.execute({ command, reason: 'A test file.' }, { agent: dsh.agent, arguments: { command, reason: 'A test file.' }, signal: new AbortController().signal }), /nobody confirmed that/);
});

test('questions of DSH itself, such as writing outside the project folder, go through it too', async () => {
  turn('{"on": true}'); standIn('unproven');
  const dsh = await session();
  assert.equal(await dsh.own.request({ toolName: 'pwsh', agent: dsh.agent, callId: 'own' }), 'rejected'); assert.deepEqual(globalThis.told, { command: 'Copy-Item a D:\\b' });
  assert.ok(dsh.end(), 'and when the plugin ends, everything is as it was');
});
