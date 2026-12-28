import type { Context } from '@deepseek-ai/cordis'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { chatNode } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Hidden transcript boundary committed by a `session/rewind` marker. */
    rewind: {
      /** First surface node removed by the adjacent replacement. */
      readonly startSeq: number
      /** Turn owning the selected user message. */
      readonly targetTurn: number
    }
  }
}

/** Hidden Chat boundary that hides the target turn and everything after it. */
export const rewindDefinition: ConversationNodeDefinition<{
  readonly startSeq: number
  readonly targetTurn: number
}> = {
  kind: 'rewind',
  target: 'chat',
  match: event => event.type === 'session/rewind'
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, match) => {
    if (match.event.type !== 'session/rewind') throw new Error('rewind start requires session/rewind')
    return {
      startSeq: match.event.data.shadowedRange.start,
      targetTurn: match.event.data.targetTurn,
    }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const anchor = context.start?.event.seq ?? context.matches[0]?.event.seq ?? context.state.startSeq
    return chatNode(context, 'rewind', anchor, context.state, { visibility: 'hidden' })
  },
}

/**
 * Register the hidden rewind transcript boundary.
 * @param ctx - owning UI Conversation context.
 */
export function registerRewindConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(rewindDefinition)
}
