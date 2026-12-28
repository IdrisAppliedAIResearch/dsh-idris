import { describe, expect, it } from 'vitest';
import { Config, validateConfig, type Config as BridgeConfig } from '../src/config.ts';

const minimal = (): BridgeConfig => ({ device: 'desktop', dataDir: 'C:\\Temp\\bridge-test', host: '127.0.0.1', port: 0, conversations: [] });
const ssh = {
  command: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe', host: '100.1.1.1', user: 'me', keyFile: 'C:\\k', knownHostsFile: 'C:\\h', remotePort: 4101, startCommand: 'start',
};

describe('configuration', () => {
  it('leaves everything optional off', () => {
    const value = (Config['~standard'].validate(minimal()) as { value: BridgeConfig }).value;
    expect(value).toMatchObject({ device: 'desktop', host: '127.0.0.1' });
    expect([value.peer, value.modelControl, value.desktopModel, value.serve, value.auth]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(() => { validateConfig(value); }).not.toThrow();
  });

  it('accepts a supervised peer', () => {
    const value = (Config['~standard'].validate({ ...minimal(), peer: { tokenFile: 'C:\\t', ssh, wake: { mac: '00-00-5E-00-53-01', broadcast: '192.0.2.255' } } }) as { value: BridgeConfig }).value;
    expect(() => { validateConfig(value); }).not.toThrow();
    expect(value.peer?.ssh?.stopCommand).toBeUndefined();
    expect(value.peer?.ssh?.fallbackHost).toBeUndefined();
  });

  it.each<[string, Partial<BridgeConfig>, RegExp]>([
    ['a public listener', { host: '0.0.0.0' }, /loopback/],
    ['a relative path', { dataDir: 'relative' }, /absolute/],
    ['two ways to reach the peer', { peer: { tokenFile: 'C:\\t', baseUrl: 'http://127.0.0.1:1', ssh } }, /exactly one/],
    ['no way to reach the peer', { peer: { tokenFile: 'C:\\t' } }, /exactly one/],
    ['a malformed MAC address', { peer: { tokenFile: 'C:\\t', ssh, wake: { mac: 'nope', broadcast: '192.0.2.255' } } }, /MAC/],
    ['a remote model endpoint', { desktopModel: { runningUrl: 'http://example.com/running', provider: 'local' } }, /loopback/],
    ['shell syntax in a script argument', {
      modelControl: {
        scriptPath: 'C:\\s.ps1', args: ['muse; whoami'], routes: [{ provider: 'a', model: 'b', healthUrl: 'http://127.0.0.1/h' }],
        defaultRoute: { provider: 'a', model: 'b', healthUrl: 'http://127.0.0.1/h' },
      },
    }, /invalid modelControl argument/],
    ['one session in two chats', {
      conversations: [{ id: 'a', sessionId: 's', title: 'A', cwd: 'C:\\' }, { id: 'b', sessionId: 's', title: 'B', cwd: 'C:\\' }],
    }, /duplicate/],
  ])('rejects %s', (_label, change, message) => {
    expect(() => { validateConfig({ ...minimal(), ...change }); }).toThrow(message);
  });
});
