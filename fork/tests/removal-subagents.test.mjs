// Subagents and teammates remove nothing and ask nobody: a question in their chat, which nobody has open, would leave them
// standing, and everybody who waits for them. They are told to list what they leave behind for the main agent.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test removal');

const plugin = name => import(pathToFileURL(path.join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris', name, 'index.js')).href);
const { apply, policyText } = await plugin('dsh-removal-approvals');
const COMMAND = "Remove-Item -LiteralPath 'C:\\Work\\old.txt'", LISTS = /full path/;
const MAIN = {}, SUBAGENT = { origin: 'subagent', delegationDepth: 1 };

/** An agent of DSH as far as the plugin sees it. `hidden` is what its tools lack. */
function agentWith(header, id = 'run-1') {
  const hidden = [];
  return { id, hidden, session: { header: { id, createdAt: Date.now(), ...header }, snapshotEvents: () => [] }, ctx: { tools: { restrict: ({ deny }) => { hidden.push(...deny); return () => hidden.splice(0); } } } };
}

/** The plugin, mounted in a DSH that has these agents. Every question is answered with no. */
function mount(config, ...agents) {
  const tools = {}, asked = [], handlers = {}, ends = [];
  let text;
  const scope = { agents: { list: () => agents }, systemPrompt: { context: entry => { ({ text } = entry); } }, on: (name, handler) => { handlers[name] = handler; }, effect: begin => ends.push(begin()) };
  apply({
    inject: ([service], use) => { if (service !== 'approval') use(scope); }, on: (name, handler) => { handlers[name] = handler; },
    tools: { register: tool => { tools[tool.name] = tool; } }, waterfall: async (_, __, request) => { asked.push(request); return 'rejected'; },
  }, config);
  const call = (name, args, agent) => ({ name, callId: '1', arguments: args, agent, signal: new AbortController().signal });
  return {
    asked, created: agent => handlers['agent/created']({ agent }), end: () => ends.forEach(stop => stop()), text: agent => text({ agent }),
    shell: (agent, command = COMMAND) => handlers['tools/pre-execute'](call('pwsh', { command }, agent), async () => ({ kind: 'not a removal' })),
    other: (agent, name) => handlers['tools/pre-execute'](call(name, { id: '1' }, agent), async () => ({ kind: 'not a removal' })),
    tool: agent => { const args = { command: COMMAND, reason: 'An old file.' }; return tools.approved_removal.execute(args, call('approved_removal', args, agent)); },
  };
}

test('a removal of a subagent or teammate is refused at once, whichever way it takes, and nobody is asked', async () => {
  for (const policy of ['ask', 'judge']) for (const header of [SUBAGENT, { delegationDepth: 2 }]) {
    const { asked, shell, other, tool } = mount({ policy }), agent = agentWith(header);
    for (const refused of [await shell(agent), await shell(agent, 'git clean -fdx'), await other(agent, 'schedule_delete')]) { assert.equal(refused.kind, 'deny', policy); assert.match(refused.reason, LISTS); }
    await assert.rejects(tool(agent), LISTS);
    assert.equal((await shell(agent, 'Get-ChildItem')).kind, 'not a removal', 'everything else is as free as before');
    assert.deepEqual(asked, [], policy);
  }
});

test('the main agent asks as before, also in a chat that was continued from another one', async () => {
  for (const header of [MAIN, { delegationDepth: 0, parentSession: 'another chat' }]) {
    const { asked, shell, tool } = mount({ policy: 'ask' }), agent = agentWith(header);
    assert.match((await shell(agent)).reason, /user rejected this removal/); await assert.rejects(tool(agent), /user rejected this removal/);
    assert.equal(asked.length, 2);
  }
});

test('in a run that nobody watches, the main agent reads why its removal did not happen', async () => {
  const { tool } = mount({ policy: 'judge' }); await assert.rejects(tool(agentWith(MAIN)), /user rejected this removal/);
});

test('subagentPolicy: ask lets them ask in their own chat', async () => {
  const agent = agentWith(SUBAGENT), { asked, shell, tool, text } = mount({ policy: 'ask', subagentPolicy: 'ask' }, agent);
  await shell(agent); await assert.rejects(tool(agent), /user rejected/);
  assert.equal(asked.length, 2); assert.deepEqual(agent.hidden, []); assert.equal(text(agent), text(agentWith(MAIN)));
});

test('the tool for removals is not among theirs, also of those that begin later, and is back when the plugin goes', () => {
  const early = agentWith(SUBAGENT, 'early'), late = agentWith(SUBAGENT, 'late'), main = agentWith(MAIN, 'main'), { created, end } = mount({ policy: 'ask' }, early, main);
  created(late); created(late); created(main);
  assert.deepEqual([early, late, main].map(agent => agent.hidden), [['approved_removal'], ['approved_removal'], []]);
  end(); assert.deepEqual([early, late].map(agent => agent.hidden), [[], []]);
});

test('a DSH in which the tool cannot be hidden still starts its subagents', () => {
  const agent = agentWith(SUBAGENT); agent.ctx.tools.restrict = () => { throw new Error('unknown global tool'); };
  assert.doesNotThrow(() => mount({ policy: 'ask' }).created(agent));
});

test('each agent reads what holds for it', () => {
  const { text } = mount({ policy: 'ask' }), main = text(agentWith(MAIN)), theirs = text(agentWith(SUBAGENT));
  assert.match(main, /approved_removal[\s\S]*Subagents and teammates cannot remove anything[\s\S]*as your last step/); assert.equal(text(undefined), main, 'an assembly without an agent');
  assert.match(theirs, /you remove nothing[\s\S]*End your last message[\s\S]*delete, keep or unsure/); assert.doesNotMatch(theirs, /approved_removal/);
  assert.equal(policyText('judge', {}, agentWith(SUBAGENT)), theirs);
  for (const policy of ['never', 'off']) assert.equal(policyText(policy, {}, agentWith(SUBAGENT)), policyText(policy, {}, agentWith(MAIN)), policy);
});
