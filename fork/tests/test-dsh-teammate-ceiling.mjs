// Plugin-layer test: @idris/dsh-teammate-ceiling (fail-closed binding).
// Muse and Mistral 5 Nano children must launch on their respective 232K entries:
// fresh team spawns are auto-bound; everything unbounded errors.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const PM = pathToFileURL(homedir()).href + '/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-teammate-ceiling/index.js';
const m = await import(PM);

let passed = 0;
const check = (label, cond, extra = '') => {
  assert.ok(cond, `${label} ${extra}`);
  passed++;
  console.log(`PASS ${label}`);
};
const expectError = async (label, fn, needle) => {
  try { await fn(); } catch (e) {
    check(label, /teammate-ceiling:/.test(e.message) && e.message.includes(needle), e.message);
    return;
  }
  assert.fail(`${label}: expected throw, got success`);
};

const parent = (model) => ({
  session: { requestHeader: () => ({ config: model === undefined ? {} : { model } }) },
});
const CFG = { enabled: true, mainModel: 'muse-glimmer', teammateModel: 'muse-glimmer-subagent', teammateProvider: 'local', spawnProvider: 'spawn' };
check('Config defaults include the Nano ceiling route', m.Config({}).nanoTeammateModel === 'mistral-5-nano-subagent');
const teamSpec = (over = {}) => ({
  childId: 'child-1', provider: 'spawn', label: 'worker',
  request: { prompt: [{ type: 'text', text: 'do the thing' }], parent: parent('muse-glimmer') },
  signal: new AbortController().signal,
  ...over,
});
const toolSpec = (over = {}) => ({
  provider: 'spawn', label: 'worker',
  request: { prompt: [{ type: 'text', text: 'do the thing' }], parent: parent('muse-glimmer') },
  signal: new AbortController().signal,
  ...over,
});
const d = (spec, cfg = CFG) => m.decideLaunch(spec, cfg);

// Gate decisions
check('fresh Muse team spawn -> bind', d(teamSpec()).action === 'bind');
check('qwen4 lead team spawn -> error (unsupported lead)', d(teamSpec({ request: { prompt: [], parent: parent('qwen4-35b-a3b') } })).action === 'error');
check('fork team spawn -> error', d(teamSpec({ provider: 'fork' })).action === 'error');
check('explicit ceiling options -> pass', d(teamSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer-subagent' } } })).action === 'pass');
check('explicit other route -> error', d(teamSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer' } } })).action === 'error');
check('Muse tool spawn without options -> error', d(toolSpec()).action === 'error');
check('Muse tool spawn with ceiling -> pass', d(toolSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer-subagent' } } })).action === 'pass');
check('qwen4 tool spawn -> pass (unsupported tool route)', d(toolSpec({ request: { prompt: [], parent: parent('qwen4-35b-a3b') } })).action === 'pass');
check('fork tool spawn -> error', d(toolSpec({ provider: 'fork' })).action === 'error');
check('undetectable parent team spawn -> error (fail closed)', d(teamSpec({ request: { prompt: [], parent: { session: {} } } })).action === 'error');
check('undetectable parent tool spawn -> pass', d(toolSpec({ request: { prompt: [], parent: { session: {} } } })).action === 'pass');
check('empty parent model team spawn -> error', d(teamSpec({ request: { prompt: [], parent: parent('') } })).action === 'error');
const throwingParent = { session: { requestHeader() { throw Error('header unavailable'); } } };
check('throwing parent team spawn -> error', d(teamSpec({ request: { prompt: [], parent: throwingParent } })).action === 'error');
check('throwing parent tool spawn -> pass', d(toolSpec({ request: { prompt: [], parent: throwingParent } })).action === 'pass');
check('disabled -> pass', d(teamSpec(), { ...CFG, enabled: false }).action === 'pass');
check('null spec -> pass', d(null).action === 'pass');

// Mistral 5 Nano uses the same guard with its own 232K subagent route.
const nanoParent = parent('mistral-5-nano');
const nanoTeam = (over = {}) => teamSpec({ request: { prompt: [], parent: nanoParent }, ...over });
const nanoTool = (over = {}) => toolSpec({ request: { prompt: [], parent: nanoParent }, ...over });
check('fresh Nano team spawn -> bind', d(nanoTeam()).action === 'bind');
check('Nano bind uses mistral-5-nano-subagent', d(nanoTeam()).binding?.model === 'mistral-5-nano-subagent');
check('Nano explicit ceiling options -> pass', d(nanoTeam({ request: { prompt: [], parent: nanoParent, agentOptions: { provider: 'local', model: 'mistral-5-nano-subagent' } } })).action === 'pass');
check('Nano tool spawn without options -> error', d(nanoTool()).action === 'error');
check('Nano tool spawn with ceiling -> pass', d(nanoTool({ request: { prompt: [], parent: nanoParent, agentOptions: { provider: 'local', model: 'mistral-5-nano-subagent' } } })).action === 'pass');
check('Nano fork team spawn -> error', d(nanoTeam({ provider: 'fork' })).action === 'error');
check('Nano wrong ceiling route -> error', d(nanoTeam({ request: { prompt: [], parent: nanoParent, agentOptions: { provider: 'local', model: 'muse-glimmer-subagent' } } })).action === 'error');
const nanoBound = m.bindTeammateSpec(nanoTeam(), CFG);
check('Nano bind injects mistral-5-nano-subagent', nanoBound.request.agentOptions.provider === 'local' && nanoBound.request.agentOptions.model === 'mistral-5-nano-subagent');

// delegate_muse relay exception (2026-12-23): 300K delegate entry + marker passes
// only for non-team tool calls; teammates always stay on their 232K route.
const CFG_DELEGATE = { ...CFG, delegateModel: 'muse-glimmer-delegate', delegateProvider: 'local' };
check('delegateBatch + delegate entry -> pass', d(toolSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' }, delegateBatch: true } }), CFG_DELEGATE).action === 'pass');
check('delegate entry without marker -> error (co-resident stays 232K)', d(toolSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' } } }), CFG_DELEGATE).action === 'error');
check('marker with wrong model -> error', d(toolSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer' }, delegateBatch: true } }), CFG_DELEGATE).action === 'error');
check('marker on team spawn with delegate entry -> error (teammates stay 232K)', d(teamSpec({ request: { prompt: [], parent: parent('muse-glimmer'), agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' }, delegateBatch: true } }), CFG_DELEGATE).action === 'error');
check('delegate marker does not allow unsupported team fork', d(teamSpec({ provider: 'fork', request: { prompt: [], parent: parent('qwen4-35b-a3b'), agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' }, delegateBatch: true } }), CFG_DELEGATE).action === 'error');
check('delegate marker does not allow unknown-parent team', d(teamSpec({ request: { prompt: [], parent: { session: {} }, agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' }, delegateBatch: true } }), CFG_DELEGATE).action === 'error');
check('Nano non-team delegate exception -> pass', d(toolSpec({ request: { prompt: [], parent: parent('mistral-5-nano'), agentOptions: { provider: 'local', model: 'muse-glimmer-delegate' }, delegateBatch: true } }), CFG_DELEGATE).action === 'pass');

const bound = m.bindTeammateSpec(teamSpec(), CFG);
check('bind injects local/muse-glimmer-subagent', bound.request.agentOptions.provider === 'local' && bound.request.agentOptions.model === 'muse-glimmer-subagent');
check('bind preserves prompt/parent', bound.request.prompt[0].text === 'do the thing' && bound.childId === 'child-1');

// End-to-end through apply() with a fake ctx
const seen = [];
const original = async (spec) => { seen.push(spec); return { childId: spec.childId ?? 'gen-1' }; };
let disposeFn;
const ctx = {
  subagents: { startActivation: original },
  logger: { info: () => {} },
  effect: (fn) => { disposeFn = fn; },
};
m.apply(ctx, CFG);
check('wrapper installed', ctx.subagents.startActivation !== original);

await ctx.subagents.startActivation(teamSpec());
check('team spawn reaches original bound', seen.at(-1).request.agentOptions?.model === 'muse-glimmer-subagent');
await ctx.subagents.startActivation(nanoTeam());
check('Nano team spawn reaches original bound', seen.at(-1).request.agentOptions?.model === 'mistral-5-nano-subagent');

await expectError('fork team spawn throws', () => ctx.subagents.startActivation(teamSpec({ provider: 'fork' })), 'fork spawns keep the parent route');
await expectError('qwen4 team spawn throws', () => ctx.subagents.startActivation(teamSpec({ request: { prompt: [], parent: parent('qwen4-35b-a3b') } })), 'require a Muse Glimmer or Mistral 5 Nano lead');
await expectError('unbound Muse tool spawn throws', () => ctx.subagents.startActivation(toolSpec()), 'must bind provider: local');
check('thrown spawns never reached original', seen.length === 2);

disposeFn()();
check('dispose restores original method', ctx.subagents.startActivation === original);

console.log(`\n=== ${passed} teammate-ceiling checks passed ===`);
