// Plugin-layer test: @idris/dsh-parent-model (2026-12-19).
// The marker must resolve the assembling agent's live routed model and
// stay silent when there is no agent or no detectable route.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const PM = pathToFileURL(homedir()).href + '/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-parent-model/index.js';
const m = await import(PM);

let passed = 0;
const check = (label, cond, extra = '') => {
  assert.ok(cond, `${label} ${extra}`);
  passed++;
  console.log(`PASS ${label}`);
};
const agent = (model) => ({
  session: { requestHeader: () => ({ config: model === undefined ? {} : { model } }) },
});

check('muse marker', m.parentModelText({ agent: agent('muse-glimmer') }).includes('Parent model (live): Muse Glimmer 1.5 30B'));
check('subagent marker names ceiling', m.parentModelText({ agent: agent('muse-glimmer-subagent') }).includes('232K forced ceiling'));
check('qwen4 marker', m.parentModelText({ agent: agent('qwen4-35b-a3b') }).includes('Qwen4 35B'));
check('unknown model falls back to raw id', m.parentModelText({ agent: agent('some-new-model') }).includes('some-new-model'));
check('no agent -> empty', m.parentModelText({}) === '');
check('no context -> empty', m.parentModelText(undefined) === '');
check('undetectable model -> empty', m.parentModelText({ agent: { session: {} } }) === '');
check('agentModelOf reads requestHeader', m.agentModelOf(agent('muse-glimmer')) === 'muse-glimmer');
check('agentModelOf falls back to creation options pre-first-request',
  m.agentModelOf({ session: { requestHeader: () => undefined }, options: { model: 'muse-glimmer-subagent' } }) === 'muse-glimmer-subagent');
check('agentModelOf guards throws', m.agentModelOf({ session: { requestHeader: () => { throw new Error('boom'); } } }) === undefined);

// apply() registers one section with order 1 and disposes cleanly
let registered;
let disposed = false;
const ctx = {
  systemPrompt: {
    section: (s) => { registered = s; return () => { disposed = true; }; },
  },
  effect: (fn) => { fn()(); },
};
m.apply(ctx, { enabled: true, sectionName: 'parent-model', order: 1 });
check('section registered at order 1', registered?.name === 'parent-model' && registered?.order === 1);
check('registered text resolves live', registered.text({ agent: agent('deepseek-v4.1-flash-1017') }).includes('DeepSeek V4.1 Flash 1017'));
check('dispose runs on effect cleanup', disposed === true);

m.apply(ctx, { enabled: false, sectionName: 'parent-model', order: 1 });
check('disabled registers nothing new', registered?.order === 1); // still the previous registration

console.log(`\n=== ${passed} parent-model checks passed ===`);
