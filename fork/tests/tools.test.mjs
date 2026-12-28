// Says when the shared tools have moved on. They belong to opencode-toolkit; our plugins are tested with one version of them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const FORK = path.resolve(import.meta.dirname, '..'), { project, version, commit } = JSON.parse(fs.readFileSync(path.join(FORK, 'tools.json'), 'utf8'));
const next = path.resolve(FORK, '../..', path.basename(project)), here = !fs.existsSync(path.join(next, '.git')) && 'there is no copy of that project next to this one';
const git = (...args) => execFileSync('git', ['-C', next, ...args], { encoding: 'utf8' }).trim();

test('the shared tools are still those of the version in tools.json', { skip: here }, () => {
  assert.equal(git('rev-parse', 'HEAD:tools'), git('rev-parse', `${commit}:tools`), `${path.basename(project)} has changed its tools since ${version}. Put its new version and commit into fork/tools.json and run these tests with it.`);
});

test('skills that both agents have are the same in both projects', { skip: here }, () => {
  for (const name of ['gpu-kill-window/templates', 'update-desktop-ui']) {
    const theirs = git('ls-tree', '-r', '--name-only', commit, `opencode/skills/${name}`).split('\n');
    assert.ok(theirs.length && theirs[0], name);
    for (const file of theirs) assert.equal(fs.readFileSync(path.join(FORK, file.replace('opencode/', '')), 'utf8').trimEnd(), git('show', `${commit}:${file}`), file);
  }
});
