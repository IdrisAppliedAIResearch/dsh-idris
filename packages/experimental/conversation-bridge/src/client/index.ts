/** Browser half of the bridge: gives its tools their own rows in the DSH web page, and the message after a restart its own notice. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { BridgeRow } from './BridgeRow.tsx'
import { turnTrigger } from './RestartNotice.tsx'
import { BRIDGE_TOOLS } from './rows.ts'

export const inject = ['slots']

export function apply(ctx: Context): void {
  for (const key of BRIDGE_TOOLS) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key }, BridgeRow))
  }
  // DSH has one row for everything that wakes an agent. Only a restart is drawn here, the rest by the row that is there already.
  const row = turnTrigger(() => ctx.slots.entries('conversation.chat.node').find(({ options, component }) => options.key === 'turn-trigger' && component !== row)?.component)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'turn-trigger', priority: -1, locale: 'chat' }, row))
}
