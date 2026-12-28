import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { publicPort, publish } from '../src/publish.ts';
import { cleanup, directory, pause, until } from './support.ts';

const CHAT = 4100;

describe('the address on the tailnet', () => {
  it.each<[string, string | undefined, number | undefined]>([
    ['no sign-in', undefined, CHAT],
    ['one that is off', '{"on": false, "doors": {"chat": 4122}}', CHAT],
    ['one that is on', '\uFEFF{"on": true, "doors": {"chat": 4122, "dsh": 4121}}', 4122],
    ['one that is on and does not say where', '{"on": true, "doors": {"dsh": 4121}}', undefined],
    ['one that points at the open chat', '{"on": true, "doors": {"chat": 4100}}', undefined],
    ['one with an impossible port', '{"on": true, "doors": {"chat": "4122"}}', undefined],
    ['one that says neither on nor off', '{"doors": {"chat": 4122}}', undefined],
    ['a file that is cut off', '{"on": tr', undefined],
    ['an empty file', '', undefined],
  ])('with %s', async (_name, content, expected) => {
    const file = join(await directory(), 'live.json');
    if (content !== undefined) await writeFile(file, content);
    expect(await publicPort(file, CHAT)).toBe(expected);
  });

  it('needs no file at all', async () => {
    expect(await publicPort(undefined, CHAT)).toBe(CHAT);
  });

  const observe = (options: { file?: string; answers?: Array<number | undefined> }) => {
    const log: string[] = [];
    const warnings: string[] = [];
    const state = { looks: 0, end: (_output: string): void => undefined, answers: options.answers ?? [] };
    const stop = publish({ command: 'tailscale', httpsPort: 8446, ...(options.file === undefined ? {} : { signInFile: options.file }) }, CHAT, message => { warnings.push(message); }, {
      lookMs: 10, retryMs: 10,
      share: (port, onExit) => { log.push(`+${port}`); state.end = onExit; return { stop: () => { log.push(`-${port}`); onExit('stopped'); } }; },
      // The last answer stays.
      ...(options.answers === undefined ? {} : { target: () => { state.looks += 1; return Promise.resolve(state.answers.length > 1 ? state.answers.shift() : state.answers[0]); } }),
    });
    cleanup(stop);
    const looked = async (count: number): Promise<void> => { const now = state.looks; await until(() => state.looks >= now + count, `${count} looks`); };
    return { log, warnings, state, stop, looked };
  };

  it('follows the file of the sign-in while it runs', async () => {
    const file = join(await directory(), 'live.json');
    const { log } = observe({ file });
    await until(() => log.length === 1, 'open');
    await writeFile(file, '{"on": true, "doors": {"chat": 4122}}');
    await until(() => log.length === 3, 'behind the sign-in');
    await rm(file);
    await until(() => log.length === 5, 'open again');
    expect(log).toEqual(['+4100', '-4100', '+4122', '-4122', '+4100']);
  });

  it('opens the chat only when the sign-in is surely off', async () => {
    const { log, warnings, state, stop, looked } = observe({ answers: [4122] });
    await until(() => log.length === 1, 'behind the sign-in');
    // Once missing, as while the file is replaced.
    state.answers = [CHAT, 4122];
    await looked(4);
    expect(log).toEqual(['+4122']);

    state.answers = [undefined];
    await until(() => log.length === 2, 'closed');
    await looked(4);
    expect(log).toEqual(['+4122', '-4122']);
    expect(warnings).toEqual([expect.stringContaining('does not say where')]);
    state.answers = [CHAT, undefined];
    await looked(4);
    expect(log).toHaveLength(2);

    state.answers = [CHAT];
    await until(() => log.length === 3, 'open');
    // Tailscale ended by itself: again, and to the same place.
    state.end('address in use');
    await until(() => log.length === 4, 'again');
    expect(warnings.at(-1)).toBe('tailnet publishing stopped: address in use');
    stop();
    await pause(40);
    expect(log).toEqual(['+4122', '-4122', '+4100', '+4100', '-4100']);
  });
});
