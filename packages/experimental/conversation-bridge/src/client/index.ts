/** Browser half of the bridge: gives its tools their own rows in the DSH web page. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { BridgeRow } from './BridgeRow.tsx'
import { BRIDGE_TOOLS } from './rows.ts'

export const inject = ['slots']

export function apply(ctx: Context): void {
  for (const key of BRIDGE_TOOLS) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key }, BridgeRow))
  }
}
