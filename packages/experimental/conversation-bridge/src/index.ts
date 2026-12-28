import type { Context } from '@deepseek-ai/cordis';
import { Config, validateConfig } from './config.ts';
import { BridgeHttpServer } from './http.ts';
import { BridgeManager } from './manager.ts';
import { publish } from './publish.ts';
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
  const stopServing = config.serve === undefined ? undefined : publish(config.serve, config.port, message => { ctx.logger.warn(message); });
  ctx.effect(() => async () => {
    stopServing?.();
    await http.stop();
    await manager.dispose();
  }, 'conversation-bridge.dispose()');
}

export { Config } from './config.ts';
export type { ConversationConfig, DesktopModelConfig, ModelControlConfig, ModelRouteConfig, PeerConfig } from './config.ts';
export { BridgeHttpServer } from './http.ts';
export { BridgeManager } from './manager.ts';
export { ConversationRouter, parseAudience } from './router.ts';
export type { BridgeMessage, Device, RouterState, TurnRecord } from './router.ts';
