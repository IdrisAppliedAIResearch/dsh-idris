/** Keeps the desktop connected to the laptop bridge, and starts that bridge on demand. */

import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { connect, createServer } from 'node:net';
import type { PeerConfig, SshConfig, WakeConfig } from './config.ts';
import { PROTOCOL, type PeerClient } from './remote.ts';

/**
 * `offline`: the device does not answer. `stopped`: it answers but its bridge
 * is not running. `starting`: its bridge has been asked to start.
 */
export type LinkState = 'connecting' | 'offline' | 'stopped' | 'starting' | 'online' | 'incompatible';

export interface LinkStatus {
  readonly state: LinkState;
  readonly detail?: string;
  readonly since: string;
}

export interface PeerLinkOptions {
  readonly config: PeerConfig;
  readonly client: PeerClient;
  /** Something is waiting for the laptop, so wake and start it. */
  readonly demanded: () => boolean;
  /** Exchange state. Runs on every pass while online. */
  readonly exchange: () => Promise<void>;
  /** Runs on every pass, online or not. */
  readonly sweep: () => void;
  readonly onChange: () => void;
  readonly log: (message: string) => void;
  /** Whether an address accepts SSH connections. Replaced in tests. */
  readonly probe?: (host: string) => Promise<boolean>;
  /** Runs a command on the laptop. Replaced in tests. */
  readonly run?: (command: string) => Promise<void>;
}

/** The laptop dropped off while a command ran there. Nobody knows how far it got. */
export class ConnectionLost extends Error {}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const RESTART_INTERVAL_MS = 60_000;
const WAKE_INTERVAL_MS = 30_000;

/**
 * Runs a helper that cannot outlive this process. Desktop Controls stops the
 * harness with a hard kill, which leaves ordinary Windows children behind, so
 * the wrapper kills the helper as soon as its own stdin closes.
 */
const GUARD = [
  'const {spawn}=require("node:child_process");',
  'const [command,...args]=process.argv.slice(1);',
  'const child=spawn(command,args,{stdio:["ignore","inherit","inherit"],windowsHide:true});',
  'const stop=()=>{child.kill()};',
  'process.stdin.on("end",stop).on("error",stop).resume();',
  'child.on("exit",code=>process.exit(code??1)).on("error",error=>{console.error(error.message);process.exit(127)});',
].join('');

export class GuardedProcess {
  private readonly child: ChildProcess;
  private tail = '';
  exited = false;

  constructor(command: string, args: readonly string[], onExit: (output: string) => void) {
    this.child = spawn(process.execPath, ['-e', GUARD, '--', command, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const collect = (chunk: Buffer): void => { this.tail = `${this.tail}${chunk.toString('utf8')}`.slice(-2_000); };
    this.child.stdout?.on('data', collect);
    this.child.stderr?.on('data', collect);
    this.child.stdin?.on('error', () => undefined);
    const finish = (): void => {
      if (this.exited) return;
      this.exited = true;
      onExit(this.output);
    };
    this.child.on('exit', finish).on('error', error => { this.tail += error.message; finish(); });
  }

  /** Recent output without OpenSSH's advisory banner lines. */
  get output(): string {
    return this.tail.split(/\r?\n/).filter(line => line.trim() !== '' && !line.startsWith('**')).join(' ').trim();
  }

  stop(): void {
    this.child.stdin?.end();
  }
}

export async function reachable(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  return await new Promise<boolean>(resolve => {
    const socket = connect({ host, port });
    const finish = (value: boolean): void => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => { finish(false); });
    socket.once('connect', () => { finish(true); }).once('error', () => { finish(false); });
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
  if (address === null || typeof address === 'string') throw new Error('no free local port');
  return address.port;
}

async function sendWakePacket(config: WakeConfig): Promise<void> {
  const mac = Buffer.from(config.mac.replaceAll(/[:-]/g, ''), 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => mac)]);
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, config.interface, () => {
        socket.setBroadcast(true);
        socket.send(packet, 9, config.broadcast, error => { if (error === null) resolve(); else reject(error); });
      });
    });
  } finally {
    socket.close();
  }
}

export class PeerLink {
  private current: LinkStatus = { state: 'connecting', since: new Date().toISOString() };
  private tunnel: { readonly process: GuardedProcess; readonly port: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private failures = 0;
  private lastStart = 0;
  private lastWake = 0;
  /** The address that answered most recently. */
  private host: string | undefined;

  constructor(private readonly options: PeerLinkOptions) {}

  get status(): LinkStatus {
    return this.current;
  }

  get online(): boolean {
    return this.current.state === 'online';
  }

  /** Address of the peer bridge while a route to it exists. */
  baseUrl(): string | undefined {
    const { config } = this.options;
    if (config.baseUrl !== undefined) return config.baseUrl;
    return this.tunnel === undefined || this.tunnel.process.exited ? undefined : `http://127.0.0.1:${this.tunnel.port}`;
  }

  start(): void {
    this.schedule(0);
  }

  /** Run a pass now. Resolves after a pass that began at or after this call. */
  async kick(): Promise<void> {
    if (this.stopped) return;
    if (this.pass !== undefined) {
      this.again = true;
      await this.pass;
      if (this.pass !== undefined) await this.pass;
      return;
    }
    clearTimeout(this.timer);
    this.pass = this.run();
    await this.pass;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.closeTunnel();
  }

  /** Stop the remote bridge process. The device itself stays on. */
  async stopRemote(): Promise<void> {
    const ssh = this.options.config.ssh;
    if (ssh?.stopCommand !== undefined) await this.runRemote(ssh, ssh.stopCommand);
    this.lastStart = 0;
    this.set('stopped');
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.kick(); }, delay);
    this.timer.unref();
  }

  private async run(): Promise<void> {
    try {
      do {
        this.again = false;
        try {
          await this.check();
        } catch (error: unknown) {
          this.options.log(`laptop link check failed: ${errorText(error)}`);
        }
        this.options.sweep();
      } while (this.again && !this.stopped);
    } finally {
      this.pass = undefined;
      const active = this.online || this.current.state === 'starting';
      this.schedule(active ? this.options.config.pollIntervalMs ?? 2_000 : this.options.demanded() ? 3_000 : 10_000);
    }
  }

  private async check(): Promise<void> {
    const ssh = this.options.config.ssh;
    if (ssh !== undefined && this.baseUrl() === undefined && !await this.openTunnel(ssh)) return;
    let protocol: number;
    try {
      protocol = await this.options.client.health();
    } catch (error: unknown) {
      await this.handleNoBridge(ssh, error);
      return;
    }
    this.failures = 0;
    if (protocol !== PROTOCOL) {
      this.set('incompatible', `The laptop bridge speaks protocol ${protocol}, not ${PROTOCOL}. Redeploy it.`);
      return;
    }
    this.set('online');
    await this.options.exchange();
  }

  private async handleNoBridge(ssh: SshConfig | undefined, error: unknown): Promise<void> {
    if (this.stopped) return;
    this.failures += 1;
    if (ssh === undefined) {
      this.set('offline', errorText(error));
      return;
    }
    if (!await this.findHost(ssh)) {
      this.closeTunnel();
      await this.goOffline();
      return;
    }
    // A tunnel can stay up while no longer forwarding, for example after the laptop slept.
    if (this.failures % 5 === 0) this.closeTunnel();
    if (!this.options.demanded()) {
      this.set('stopped');
      return;
    }
    if (Date.now() - this.lastStart < RESTART_INTERVAL_MS) return;
    this.lastStart = Date.now();
    this.set('starting', 'Starting the laptop agent.');
    try {
      await this.runRemote(ssh, ssh.startCommand);
    } catch (startError: unknown) {
      // It may have fallen asleep right then, because nothing had kept it awake. Then wake it and try again at once.
      if (startError instanceof ConnectionLost) this.lastStart = 0;
      this.options.log(`laptop bridge start failed: ${errorText(startError)}`);
      this.set('stopped', `The laptop agent did not start: ${errorText(startError)}`);
    }
  }

  private async goOffline(): Promise<void> {
    const wake = this.options.config.wake;
    if (!this.options.demanded() || wake === undefined) {
      this.set('offline', 'The laptop is off, asleep, or away from the network.');
      return;
    }
    this.set('offline', 'The laptop is not answering. A wake signal was sent; it only helps if the laptop is asleep.');
    if (Date.now() - this.lastWake < WAKE_INTERVAL_MS) return;
    this.lastWake = Date.now();
    await sendWakePacket(wake).catch(error => { this.options.log(`wake packet failed: ${errorText(error)}`); });
  }

  private async openTunnel(ssh: SshConfig): Promise<boolean> {
    const host = await this.findHost(ssh);
    if (host === undefined) {
      await this.goOffline();
      return false;
    }
    const port = await freePort();
    const process = new GuardedProcess(ssh.command, [
      '-N', '-T', ...this.sshOptions(ssh),
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      '-L', `127.0.0.1:${port}:127.0.0.1:${ssh.remotePort}`, `${ssh.user}@${host}`,
    ], output => {
      if (this.stopped || this.tunnel?.process !== process) return;
      this.tunnel = undefined;
      if (output !== '') this.options.log(`laptop tunnel closed: ${output.slice(-300)}`);
    });
    this.tunnel = { process, port };
    const deadline = Date.now() + 12_000;
    while (!process.exited && !this.stopped && Date.now() < deadline) {
      if (await reachable('127.0.0.1', port, 500)) return true;
      await new Promise<void>(resolve => { setTimeout(resolve, 200); });
    }
    const reason = process.output.slice(-300);
    this.closeTunnel();
    this.set('offline', `Could not open a connection to the laptop${reason === '' ? '.' : `: ${reason}`}`);
    return false;
  }

  /** Pick an address that answers, preferring the main one. */
  private async findHost(ssh: SshConfig): Promise<string | undefined> {
    // Even an attempt at the local address can wake a sleeping laptop, so it is only made when there is work for it.
    const hosts = [ssh.host, ...ssh.fallbackHost === undefined || !this.options.demanded() ? [] : [ssh.fallbackHost]];
    const probe = this.options.probe ?? (host => reachable(host, 22));
    const answers = await Promise.all(hosts.map(host => probe(host)));
    this.host = hosts.find((_host, index) => answers[index] === true);
    return this.host;
  }

  private closeTunnel(): void {
    const tunnel = this.tunnel;
    this.tunnel = undefined;
    tunnel?.process.stop();
  }

  private sshOptions(ssh: SshConfig): string[] {
    return [
      '-i', ssh.keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${ssh.knownHostsFile}`,
      // Whatever address is used, it must prove it is the same machine.
      '-o', `HostKeyAlias=${ssh.host}`,
    ];
  }

  private async runRemote(ssh: SshConfig, command: string): Promise<void> {
    if (this.options.run !== undefined) { await this.options.run(command); return; }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(ssh.command, [
        ...this.sshOptions(ssh), '-o', 'ServerAliveInterval=4', '-o', 'ServerAliveCountMax=3', `${ssh.user}@${this.host ?? ssh.host}`, command,
      ], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000,
      });
      let output = '';
      const collect = (chunk: Buffer): void => { output = `${output}${chunk.toString('utf8')}`.slice(-2_000); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('error', reject).once('exit', code => {
        if (code === 0) { resolve(); return; }
        const lines = output.split(/\r?\n/).filter(line => line.trim() !== '' && !line.startsWith('**'));
        const reason = lines.join(' ').trim().slice(-300) || `exit code ${code ?? 'timeout'}`;
        // ssh ends with 255 when its connection breaks, and without a code when it had to be stopped.
        reject(code === 255 || code === null ? new ConnectionLost(reason) : new Error(reason));
      });
    });
  }

  private set(state: LinkState, detail?: string): void {
    if (this.current.state === state && this.current.detail === detail) return;
    const since = this.current.state === state ? this.current.since : new Date().toISOString();
    this.current = { state, since, ...(detail === undefined ? {} : { detail }) };
    this.options.onChange();
  }
}
