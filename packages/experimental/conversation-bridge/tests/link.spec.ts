import { execFileSync, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ConnectionLost, GuardedProcess, PeerLink } from '../src/link.ts';
import { cleanup, pause, until } from './support.ts';

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe('GuardedProcess', () => {
  const helper = 'console.log("pid=" + process.pid); setInterval(() => {}, 1000)';
  const pidFrom = (output: string): number => Number(/pid=(\d+)/.exec(output)?.[1] ?? 0);

  it('runs a helper and stops it on request', async () => {
    let exited = false;
    const guarded = new GuardedProcess(process.execPath, ['-e', helper], () => { exited = true; });
    await until(() => pidFrom(guarded.output) > 0, 'helper output');
    const pid = pidFrom(guarded.output);
    expect(alive(pid)).toBe(true);
    guarded.stop();
    await until(() => exited && !alive(pid), 'helper stopped');
  });

  it('takes the helper down when the harness is killed outright', async () => {
    const link = new URL('../src/link.ts', import.meta.url).href;
    const parent = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', `
      const { GuardedProcess } = await import(${JSON.stringify(link)});
      const guarded = new GuardedProcess(process.execPath, ['-e', ${JSON.stringify(helper)}], () => {});
      const timer = setInterval(() => { if (guarded.output) { console.log(guarded.output); clearInterval(timer); } }, 20);
      setInterval(() => {}, 1000);
    `], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    parent.stdout.on('data', chunk => { output += String(chunk); });
    parent.stderr.on('data', chunk => { output += String(chunk); });
    cleanup(() => { parent.kill(); });
    await until(() => pidFrom(output) > 0 || parent.exitCode !== null, 'helper output');
    expect(output).toMatch(/pid=\d+/);
    const pid = pidFrom(output);
    // The same hard stop Desktop Controls uses.
    if (process.platform === 'win32') execFileSync('taskkill', ['/F', '/PID', String(parent.pid)]);
    else parent.kill('SIGKILL');
    await until(() => !alive(pid), 'orphaned helper gone');
  });

  it('reports why a helper could not start', async () => {
    let reason: string | undefined;
    const guarded = new GuardedProcess('no-such-program-here', [], output => { reason = output; });
    await until(() => reason !== undefined, 'exit');
    expect(reason).toContain('ENOENT');
    expect(guarded.exited).toBe(true);
    await pause(0);
  });
});

describe('PeerLink', () => {
  it('leaves a sleeping laptop alone until there is work for it', async () => {
    const tried: string[] = [];
    let work = false;
    const link = new PeerLink({
      config: {
        tokenFile: 'token', pollIntervalMs: 60_000,
        ssh: { command: 'ssh', user: 'me', host: 'tailnet', fallbackHost: 'local', keyFile: 'key', knownHostsFile: 'hosts', remotePort: 1, startCommand: 'start' },
      },
      client: {} as never, demanded: () => work, exchange: async () => undefined, sweep: () => undefined, onChange: () => undefined, log: () => undefined,
      probe: host => { tried.push(host); return Promise.resolve(false); },
    });
    cleanup(() => { link.stop(); });
    await link.kick();
    expect(tried).toEqual(['tailnet']);
    work = true;
    await link.kick();
    expect(tried).toEqual(['tailnet', 'tailnet', 'local']);
    expect(link.status.state).toBe('offline');
  });

  it('starts the laptop agent again at once if the connection broke meanwhile, and otherwise not before a minute', async () => {
    const starts: string[] = [];
    let failure: Error = new ConnectionLost('exit code 255');
    const link = new PeerLink({
      config: {
        tokenFile: 'token', pollIntervalMs: 60_000, baseUrl: 'http://127.0.0.1:1',
        ssh: { command: 'ssh', user: 'me', host: 'tailnet', keyFile: 'key', knownHostsFile: 'hosts', remotePort: 1, startCommand: 'start' },
      },
      client: { health: () => Promise.reject(new Error('nobody listens')) } as never,
      demanded: () => true, exchange: async () => undefined, sweep: () => undefined, onChange: () => undefined, log: () => undefined,
      probe: () => Promise.resolve(true), run: command => { starts.push(command); return Promise.reject(failure); },
    });
    cleanup(() => { link.stop(); });
    await link.kick();
    await link.kick();
    expect(starts).toEqual(['start', 'start']);
    failure = new Error('port 4101 is in use');
    await link.kick();
    await link.kick();
    expect(starts).toHaveLength(3);
    expect(link.status).toMatchObject({ state: 'stopped', detail: 'The laptop agent did not start: port 4101 is in use' });
  });
});
