import type { Context } from '@deepseek-ai/cordis';
import { Config, validateConfig } from './config.ts';
import { BridgeHttpServer } from './http.ts';
import { GuardedProcess } from './link.ts';
import { BridgeManager } from './manager.ts';
import { registerTools } from './tools.ts';

export const name = 'conversation-bridge';
export const inject = ['agents', 'llm', 'tools', 'systemPrompt', 'sessionPersistence', 'attachments'] as const;

/** Mount the shared desktop/laptop chat, its loopback HTTP adapter, and the agent tools. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  validateConfig(config);
  const manager = new BridgeManager(ctx, config);
  const http = new BridgeHttpServer(manager, config);
  try {
    await manager.init();
    await http.start();
  } catch (error: unknown) {
    await http.stop();
    await manager.dispose();
    throw error;
  }
  registerTools(ctx, manager);
  const stopServing = config.serve === undefined ? undefined : publish(ctx, config.serve, config.port);
  ctx.effect(() => async () => {
    stopServing?.();
    await http.stop();
    await manager.dispose();
  }, 'conversation-bridge.dispose()');
}

/**
 * Publish the chat on the tailnet while this process runs. Running it as the
 * signed-in user matters: a serve session owned by SYSTEM locks everyone else
 * out of the Tailscale CLI.
 */
function publish(ctx: Context, serve: NonNullable<Config['serve']>, port: number): () => void {
  let stopped = false;
  let process: GuardedProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  const start = (): void => {
    process = new GuardedProcess(serve.command, ['serve', `--https=${serve.httpsPort}`, `http://127.0.0.1:${port}`], output => {
      if (stopped) return;
      ctx.logger.warn(`tailnet publishing stopped: ${output.slice(-300)}`);
      timer = setTimeout(start, 30_000);
      timer.unref();
    });
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    process?.stop();
  };
}

export { Config } from './config.ts';
export type { ConversationConfig, DesktopModelConfig, ModelControlConfig, ModelRouteConfig, PeerConfig } from './config.ts';
export { BridgeHttpServer } from './http.ts';
export { BridgeManager } from './manager.ts';
export { ConversationRouter, parseAudience } from './router.ts';
export type { BridgeMessage, Device, RouterState, TurnRecord } from './router.ts';
