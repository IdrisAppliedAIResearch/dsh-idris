import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Service, type Context } from '@deepseek-ai/cordis';
import { createMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import type { Config } from '../src/config.ts';
import { directory, gateTool, listen, makePair, pause, StubShell, texts, until } from './support.ts';

const QUIET_MS = 40;
/** The regular housekeeping, which otherwise runs every few seconds. */
const housekeeping = (): void => { vi.advanceTimersByTime(5_000); };

beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

/** A laptop whose model is off until a chat needs it. */
async function idlePair() {
  let healthy = false;
  const health = await listen((_request, response) => { response.writeHead(healthy ? 200 : 500).end(); });
  const model = { provider: 'mock', model: 'mock', healthUrl: `${health}/health` };
  const laptopConfig: Partial<Config> = {
    modelControl: { scriptPath: 'C:\\bin\\switch.ps1', args: ['muse'], releaseArgs: ['off'], routes: [model], defaultRoute: model, pollIntervalMs: 5 },
    idle: { minutes: QUIET_MS / 60_000, stopScript: 'C:\\bin\\down.ps1' },
  };
  const pair = await makePair({ laptopConfig });
  let shell!: StubShell;
  const useShell = async (ctx: Context): Promise<void> => {
    await ctx.plugin(StubShell);
    shell = ctx.shell as StubShell;
    shell.onRun = () => { healthy = shell.commands.at(-1)!.endsWith("'muse'"); return { exitCode: 0 }; };
  };
  return { ...pair, useShell, commands: () => shell.commands.map(command => command.replaceAll(/.*\\|'/g, '')), shell: () => shell };
}

describe('when there is nothing to do', () => {
  it('unloads the model a chat had loaded and stops', async () => {
    const pair = await idlePair();
    await pair.startLaptop([textResponse('answer')], pair.useShell);
    const desktop = await pair.startDesktop();
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await until(() => texts(desktop).includes('answer'), 'answer');
    expect(pair.commands()).toEqual(['switch.ps1 muse']);
    housekeeping();
    await pause(QUIET_MS + 20);
    housekeeping();
    await until(() => pair.commands().length === 3, 'stopped');
    expect(pair.commands()).toEqual(['switch.ps1 muse', 'switch.ps1 off', 'down.ps1']);
  });

  it('stays while a reminder waits in the background', async () => {
    const jobs = [{ finishedAt: undefined as number | undefined }];
    class Jobs extends Service {
      constructor(ctx: Context) { super(ctx, 'jobs'); }
      list(): unknown[] { return jobs; }
    }
    const pair = await idlePair();
    await pair.startLaptop(undefined, async ctx => { await pair.useShell(ctx); await ctx.plugin(Jobs); });
    await pause(QUIET_MS + 20);
    housekeeping();
    await pause(20);
    expect(pair.commands()).toEqual([]);
    jobs[0]!.finishedAt = Date.now();
    await pause(QUIET_MS + 20);
    housekeeping();
    await until(() => pair.commands().includes('down.ps1'), 'stopped');
  });

  it('leaves a harness alone that the person has started, or works in', async () => {
    const pair = await idlePair();
    const marker = join(await directory(), 'started-by-chat');
    const laptopConfig = pair.laptopConfig as { -readonly [Key in keyof Config]: Config[Key] };
    laptopConfig.idle = { ...laptopConfig.idle!, onlyWhile: marker };
    let gate!: ReturnType<typeof gateTool>;
    const laptop = await pair.startLaptop([toolCallResponse('call', 'work', {}), textResponse('done')], async ctx => { await pair.useShell(ctx); gate = gateTool(ctx); });
    const quiet = async (): Promise<void> => { await pause(QUIET_MS + 20); housekeeping(); await pause(20); };
    await quiet();
    expect(pair.commands()).toEqual([]);
    // Started by a chat, but the person uses it for something of their own.
    await writeFile(marker, '');
    const own = await laptop.ctx.agentLoop.create(SessionId('private'), { provider: 'mock', model: 'mock' });
    own.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'my own work' }], source: { kind: 'user' } }));
    await until(() => gate.started() === 1, 'working');
    await quiet();
    expect(pair.commands()).toEqual([]);
    gate.release();
    await own.whenIdle();
    await quiet();
    await until(() => pair.commands().includes('down.ps1'), 'stopped');
  });

  it('keeps a task that arrives while it is stopping', async () => {
    const pair = await idlePair();
    await pair.startLaptop([textResponse('answer')], pair.useShell);
    const desktop = await pair.startDesktop();
    await until(async () => (await desktop.manager.presence()).laptop.state === 'online', 'online');
    const start = pair.shell().onRun;
    let stopped = (): void => undefined;
    pair.shell().onRun = () => new Promise(resolve => { stopped = () => { resolve({ exitCode: 0 }); }; });
    await pause(QUIET_MS + 20);
    housekeeping();
    await until(() => pair.commands().includes('down.ps1'), 'stopping');
    desktop.manager.sendHuman('chat', { text: '@laptop hello' });
    await pause(60);
    expect(desktop.manager.turns('chat').map(turn => turn.state)).toEqual(['queued']);
    pair.shell().onRun = start;
    stopped();
    await until(() => texts(desktop).includes('answer'), 'answer');
  });
});
