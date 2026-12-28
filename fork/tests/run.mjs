// Installs our plugins, skills and the bridge into a made-up home folder, as a release would, and runs the tests there.
//   npm test               all of them (in the folder fork)
//   npm test browser       only the files with this word in their name
// The browser and research tools come from the project opencode-toolkit, at the version in tools.json: from a copy next
// to this repository, or from GitHub.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FORK = path.resolve(import.meta.dirname, '..'), ROOT = path.dirname(FORK), HOME = path.join(FORK, '.test-home'), at = (...parts) => path.join(HOME, ...parts);
const words = process.argv.slice(2);
const remove = () => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const moved = text => text.replaceAll('C:\\\\Users\\\\you', JSON.stringify(HOME).slice(1, -1)).replaceAll('C:/Users/you', HOME.replaceAll('\\', '/'));
const example = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, moved(fs.readFileSync(from, 'utf8'))); };

function installTools() {
  const { project, version, commit } = JSON.parse(fs.readFileSync(path.join(FORK, 'tools.json'), 'utf8')), git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  let from = path.join(ROOT, '..', path.basename(project));
  if (!fs.existsSync(path.join(from, '.git'))) git('clone', '--quiet', '--depth', '1', '--branch', version, project, from = at('toolkit'));
  if (git('-C', from, 'rev-parse', `${version}^{commit}`) !== commit) throw new Error(`${version} of ${project} is not the commit in fork/tools.json`);
  fs.mkdirSync(at('taken'), { recursive: true });
  git('-C', from, 'archive', '--format=tar', `--output=${at('taken/tools.tar')}`, commit, 'tools');
  execFileSync('tar', ['-xf', 'tools.tar'], { cwd: at('taken') });
  fs.cpSync(at('taken/tools'), at('llm-control'), { recursive: true });
  example(at('llm-control/browser-policy.example.json'), at('llm-control/browser-policy.json'));
}

remove();
example(path.join(FORK, 'settings.example.json'), at('settings.json'));
const install = spawnSync(process.execPath, ['fork/release.mjs', 'trial', at('settings.json')], { cwd: ROOT, encoding: 'utf8' });
if (install.status) { console.error(install.stdout + install.stderr); process.exit(1); }
installTools();
for (const folder of ['llm-control/logs', 'tmp', 'AppData/Local']) fs.mkdirSync(at(folder), { recursive: true });

const env = { ...process.env, HOME, USERPROFILE: HOME, APPDATA: at('AppData/Roaming'), LOCALAPPDATA: at('AppData/Local'), TEMP: at('tmp'), TMP: at('tmp') };
let failed = 0;
for (const name of fs.readdirSync(import.meta.dirname).filter(name => /^(test-|.*\.test\.)/.test(name) && (!words.length || words.some(word => name.includes(word))))) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [...name.includes('.test.') ? ['--test'] : [], path.join('tests', name)], { cwd: FORK, env, encoding: 'utf8', timeout: 300_000 });
  if (status) failed++;
  console.log(status ? `FAILED ${name}\n${stdout}${stderr}` : `ok     ${name}  ${stdout.match(/\d+(?:\/\d+)? .*passed.*|pass \d+/g)?.at(-1) ?? ''}`);
}
if (!failed) remove();
console.log(failed ? `${failed} files failed. What was installed is in ${HOME}` : 'All tests passed.');
process.exitCode = failed ? 1 : 0;
