import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import type { ModelControlConfig } from '../src/config.ts';
import { DesktopModelGate, ScriptModelGate } from '../src/model.ts';
import { directory, listen, makeContext, StubShell } from './support.ts';

async function health(status: () => number): Promise<string> {
  return `${await listen((_request, response) => { response.writeHead(status()).end(); })}/health`;
}

async function shellContext(): Promise<{ ctx: Context; shell: StubShell }> {
  const ctx = await makeContext();
  await ctx.plugin(StubShell);
  return { ctx, shell: ctx.shell as StubShell };
}

const marker = async (): Promise<string> => join(await directory(), 'model-loaded-here');

const route = (model: string, healthUrl: string) => ({ provider: `local-${model}`, model, healthUrl });

describe('laptop model', () => {
  it('starts the default model once for simultaneous requests', async () => {
    const { shell } = await shellContext();
    let up = false;
    shell.onRun = () => { up = true; return { exitCode: 0 }; };
    const muse = route('muse', await health(() => up ? 200 : 500));
    const gate = new ScriptModelGate({ scriptPath: 'C:\\bin\\it\'s.ps1', args: ['muse'], routes: [muse], defaultRoute: muse, pollIntervalMs: 5 }, () => shell, await marker());
    expect(await gate.status()).toEqual({ state: 'none' });
    expect(await Promise.all([gate.ensure(), gate.ensure()])).toEqual([
      { provider: 'local-muse', model: 'muse' }, { provider: 'local-muse', model: 'muse' },
    ]);
    expect(shell.commands).toEqual(["& 'C:\\bin\\it''s.ps1' 'muse'"]);
  });

  it('waits for a model that is already loading instead of restarting it', async () => {
    const { shell } = await shellContext();
    let checks = 0;
    const muse = route('muse', await health(() => { checks += 1; return checks > 3 ? 200 : 503; }));
    const gate = new ScriptModelGate({ scriptPath: 'C:\\s.ps1', routes: [muse], defaultRoute: muse, pollIntervalMs: 5 }, () => shell, await marker());
    expect((await gate.status()).state).toBe('loading');
    await gate.ensure();
    expect(shell.commands).toEqual([]);
  });

  it('keeps using another healthy model, and prefers the default when both answer', async () => {
    const { shell } = await shellContext();
    let muse = 500;
    const routes = [route('qwen', await health(() => 200)), route('muse', await health(() => muse))] as const;
    const control: ModelControlConfig = { scriptPath: 'C:\\s.ps1', routes, defaultRoute: routes[1] };
    const gate = new ScriptModelGate(control, () => shell, await marker());
    expect(await gate.ensure()).toMatchObject({ model: 'qwen' });
    muse = 200;
    expect(await gate.ensure()).toMatchObject({ model: 'muse' });
    expect(shell.commands).toEqual([]);
  });

  it('explains a failed start and can try again', async () => {
    const { shell } = await shellContext();
    shell.onRun = () => ({ exitCode: 1, stderr: 'VRAM not freed\r\n (used 8000 MiB)' });
    const muse = route('muse', await health(() => 500));
    const gate = new ScriptModelGate({ scriptPath: 'C:\\s.ps1', routes: [muse], defaultRoute: muse, timeoutMs: 40, pollIntervalMs: 5 }, () => shell, await marker());
    await expect(gate.ensure()).rejects.toThrow('VRAM not freed (used 8000 MiB)');
    shell.onRun = () => ({ exitCode: 0 });
    await expect(gate.ensure()).rejects.toThrow('did not become healthy in time');
    expect(shell.commands).toHaveLength(2);
  });

  it('unloads only a model it loaded itself, and only while nothing else may be using it', async () => {
    const { shell } = await shellContext();
    let state = 200;
    shell.onRun = () => { state = shell.commands.at(-1)!.endsWith("'off'") ? 500 : 200; return { exitCode: 0 }; };
    const muse = route('muse', await health(() => state));
    const gate = new ScriptModelGate({ scriptPath: 'C:\\s.ps1', args: ['muse'], releaseArgs: ['off'], routes: [muse], defaultRoute: muse, pollIntervalMs: 5 }, () => shell, await marker());
    const nobody = 'http://127.0.0.1:9/';
    const [start, stop] = ["& 'C:\\s.ps1' 'muse'", "& 'C:\\s.ps1' 'off'"];

    // The human had loaded it.
    await gate.ensure();
    await gate.releaseOwn([nobody]);
    expect(shell.commands).toEqual([]);

    // It loaded the model, but the human's own service is running.
    state = 500;
    await gate.ensure();
    await gate.releaseOwn([nobody, await listen((_request, response) => { response.writeHead(401).end(); })]);
    expect(shell.commands).toEqual([start]);
    await gate.releaseOwn([nobody]);
    expect(shell.commands).toEqual([start, stop]);

    // It loaded the model, and then the human started one.
    await gate.ensure();
    state = 503;
    expect((await gate.status()).state).toBe('loading');
    state = 200;
    await gate.releaseOwn([nobody]);
    expect(shell.commands).toEqual([start, stop, start]);
  });

  it('still knows after a restart that it had loaded the model', async () => {
    const { shell } = await shellContext();
    let state = 500;
    shell.onRun = () => { state = shell.commands.at(-1)!.endsWith("'off'") ? 500 : 200; return { exitCode: 0 }; };
    const muse = route('muse', await health(() => state));
    const file = await marker();
    const restarted = (): ScriptModelGate => new ScriptModelGate({ scriptPath: 'C:\\s.ps1', args: ['muse'], releaseArgs: ['off'], routes: [muse], defaultRoute: muse, pollIntervalMs: 5 }, () => shell, file);
    await restarted().ensure();
    await restarted().releaseOwn([]);
    await restarted().releaseOwn([]);
    expect(shell.commands).toEqual(["& 'C:\\s.ps1' 'muse'", "& 'C:\\s.ps1' 'off'"]);
  });
});

describe('desktop model', () => {
  async function controls(options: { fail?: boolean; busyOnce?: boolean } = {}) {
    const state = { running: [] as unknown[], starts: [] as unknown[], busy: options.busyOnce === true };
    const url = await listen((request, response) => {
      const send = (status: number, value: unknown): void => { response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };
      if (request.url === '/running') { send(200, { running: state.running }); return; }
      if (request.url === '/api/status') {
        send(200, { csrf: 'token', job: state.starts.length === 0 ? null : { action: 'start', state: options.fail === true ? 'error' : 'running', message: 'pack is missing' } });
        return;
      }
      let raw = '';
      request.on('data', chunk => { raw += String(chunk); }).on('end', () => {
        if (request.headers['x-control-token'] !== 'token' || request.headers.origin !== url) { send(403, {}); return; }
        if (state.busy) { state.busy = false; send(409, {}); return; }
        state.starts.push((JSON.parse(raw) as { model: string }).model);
        if (options.fail !== true) state.running = [{ model: 'muse-glimmer', state: 'ready' }];
        send(200, {});
      });
    });
    const gate = new DesktopModelGate({ runningUrl: `${url}/running`, provider: 'local', start: { controlUrl: url, model: 'muse' }, pollIntervalMs: 5 });
    return { state, gate };
  }

  it('uses whatever is loaded and never switches it', async () => {
    const { state, gate } = await controls();
    state.running = [{ model: 'mistral-5-nano', state: 'ready' }];
    expect(await gate.ensure()).toEqual({ provider: 'local', model: 'mistral-5-nano' });
    expect(state.starts).toEqual([]);
  });

  it('starts the default through Desktop Controls when nothing is loaded, waiting out another action', async () => {
    const { state, gate } = await controls({ busyOnce: true });
    expect(await gate.ensure()).toEqual({ provider: 'local', model: 'muse-glimmer' });
    expect(state.starts).toEqual(['muse']);
  });

  it('passes on the reason when the model cannot start', async () => {
    await expect((await controls({ fail: true })).gate.ensure()).rejects.toThrow('pack is missing');
  });
});
