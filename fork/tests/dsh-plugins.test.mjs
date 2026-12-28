// The rules of the DSH plugins that need no running harness.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const load = (name, folder = 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules') => import(pathToFileURL(path.join(homedir(), folder, '@idris', name)).href);

test('settings point into the home folder until a profile says otherwise', async () => {
  const at = (...parts) => path.join(homedir(), 'llm-control', ...parts);
  const browser = (await load('dsh-browser-tools/index.js')).Config({}), research = (await load('dsh-research-tools/index.js')).Config({}), delegate = (await load('dsh-delegate-muse/index.js')).Config({});
  assert.deepEqual([browser.policy, browser.engine], [at('browser-policy.json'), pathToFileURL(at('browser-tools/lib/engine.mjs')).href]);
  assert.deepEqual([research.core, research.guidance], [pathToFileURL(at('research/core.mjs')).href, at('research/guidance.txt')]);
  assert.deepEqual([delegate.serveConfigPath, delegate.receiptPath], [at('basalt-muse.json'), at('muse-delegate-relay-receipt.json')]);
});

test('removals: what is noticed, and what is only one target', async () => {
  const { detectsRemoval, removalViolation } = await load('dsh-removal-approvals/index.js');
  for (const command of ['Remove-Item a.txt', 'rm -rf x', 'git reset --hard', 'npm uninstall x', 'DROP TABLE a', 'curl -X DELETE http://x']) assert.ok(detectsRemoval('pwsh', { command }), command);
  for (const command of ['Get-Content a.txt', 'git status', 'echo rm']) assert.ok(!detectsRemoval('pwsh', { command }), command);
  assert.ok(detectsRemoval('schedule_delete', {}));
  assert.equal(removalViolation("Remove-Item -Recurse 'C:\\one folder'"), null);
  assert.match(removalViolation('Remove-Item a.txt, b.txt'), /2 targets/); assert.match(removalViolation('rm *.log'), /Wildcard/); assert.match(removalViolation('rm a; rm b'), /2 separate/);
});

test('removals without a person: only what this run made in a scratch folder, never a protected place', async () => {
  const { judgeDecision, parseRecommendedList } = await load('dsh-removal-approvals/index.js');
  const settings = { scratchRoots: ['C:\\Temp\\dsh-', homedir()] }, now = Date.now(), fresh = { birthtimeMs: now, runStartMs: now - 60_000 };
  const verdict = (target, times = fresh, list = []) => judgeDecision(target, list, settings, times).verdict;
  assert.equal(verdict('C:\\Temp\\dsh-1\\a.txt'), 'AUTO');
  assert.equal(verdict('C:\\Temp\\dsh-1\\a.txt', { birthtimeMs: now - 9e6, runStartMs: now }), 'REVIEW'); assert.equal(verdict('C:\\Temp\\dsh-1\\a.txt', {}), 'REVIEW');
  assert.equal(verdict('C:\\Temp\\other\\a.txt'), 'REVIEW'); assert.equal(verdict('C:\\Temp\\other\\a.txt', {}, ['C:\\Temp\\other\\a.txt']), 'AUTO');
  for (const place of ['Documents\\a.txt', '.dsh\\sessions\\1', 'work\\data.sqlite']) assert.equal(verdict(path.join(homedir(), place), fresh, [path.join(homedir(), place)]), 'REVIEW', place);
  assert.deepEqual(parseRecommendedList('{"runId":"1","items":[{"path":"C:\\\\a","action":"delete"},{"path":"C:\\\\*","action":"delete"},{"path":"C:\\\\b","action":"keep"}]}'), { runId: '1', paths: ['C:\\a'] });
  assert.deepEqual(parseRecommendedList('[]'), []);
});

test('pictures cost at least what was measured for the next larger size', async () => {
  const { costFor, PRICING } = await load('dsh-image-pricing/index.js', '.dsh/profiles/web/node_modules');
  for (const [model, sizes] of Object.entries(PRICING)) {
    const most = sizes.at(-1)[1];
    assert.equal(costFor(model, 1, 1), sizes[0][1]); assert.equal(costFor(model, 2048, 2048), most); assert.equal(costFor(model, 4096, 2048), 2 * most); assert.equal(costFor(model), most);
    assert.ok(costFor(model, 600, 600) >= costFor(model, 500, 500));
  }
  assert.equal(costFor('unknown', 10, 10), undefined);
});

test('dictation: sounds that Whisper writes down are dropped, spoken words stay', async () => {
  const { stripAudioTags } = await load('dsh-stt-whisper/lib/worker.js');
  assert.equal(stripAudioTags('[MUSIC] Hello (clears throat) there.'), 'Hello there.'); assert.equal(stripAudioTags('Meet me (the tall one) at ten.'), 'Meet me (the tall one) at ten.'); assert.equal(stripAudioTags('[BLANK_AUDIO]'), '');
});
