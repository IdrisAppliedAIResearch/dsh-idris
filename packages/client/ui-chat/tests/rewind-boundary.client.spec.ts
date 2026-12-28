import { describe, expect, it } from 'vitest'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import type { ConversationTimelineSnapshot, TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ChatSnapshotBuilder } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'

function turn(index: number): TurnLocation {
  return {
    turn: index, start: undefined, end: undefined, status: 'closed', steps: [],
    data: { get: () => undefined, source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) },
  }
}

function userNode(index: number, owner = turn(index)): ChatConversationViewNode {
  return {
    key: `user:${index}`, id: String(index), kind: 'user', target: 'chat', anchorSeq: index,
    visibility: 'visible', location: { kind: 'turn', turn: owner },
    data: {
      kind: 'user', messageId: `message:${index}`, seq: index, time: index,
      content: [{ type: 'text', text: `prompt ${index}` }], source: null,
    },
  }
}

function rewindMarker(seq: number, startSeq: number, targetTurn: number): ChatConversationViewNode {
  return {
    key: `rewind:${seq}`, id: String(seq), kind: 'rewind', target: 'chat', anchorSeq: seq,
    visibility: 'hidden', location: { kind: 'unresolved' },
    data: { startSeq, targetTurn },
  }
}

function timeline(turns: readonly TurnLocation[]): ConversationTimelineSnapshot {
  return { turnOrder: turns.map(value => value.turn), turns: new Map(turns.map(value => [value.turn, value])) }
}

function visibleOrder(builder: ChatSnapshotBuilder): readonly string[] {
  return builder.groupInput().order
}

describe('rewind transcript boundaries', () => {
  it('hides the shadowed window while the continued conversation after the marker stays visible', () => {
    const builder = new ChatSnapshotBuilder()
    const turns = [turn(1), turn(2), turn(3)]
    const nodes = [userNode(10, turns[0]), userNode(20, turns[1]), userNode(21, turns[1]), rewindMarker(25, 20, 2)]
    builder.replace({ nodes, timeline: timeline(turns) })
    expect(visibleOrder(builder)).toEqual(['user:10'])

    // The re-sent prompt and every later Node anchor after the marker seq.
    builder.apply({ upserts: [userNode(30, turns[2])], timeline: timeline(turns) })
    expect(visibleOrder(builder)).toEqual(['user:10', 'user:30'])
  })

  it('also hides the rewound Turn node anchored before the shadowed range', () => {
    const builder = new ChatSnapshotBuilder()
    const turns = [turn(1), turn(2), turn(3)]
    const nodes = [
      userNode(10, turns[0]), userNode(18, turns[1]), userNode(20, turns[1]), rewindMarker(25, 20, 2),
    ]
    builder.replace({ nodes, timeline: timeline(turns) })
    expect(visibleOrder(builder)).toEqual(['user:10'])
  })

  it('keeps every committed marker so pagination cannot re-reveal an older rewind window', () => {
    const builder = new ChatSnapshotBuilder()
    const turns = [turn(1), turn(2), turn(3), turn(4)]
    const nodes = [
      userNode(10, turns[0]), userNode(20, turns[1]), rewindMarker(25, 20, 2),
      userNode(30, turns[2]), userNode(40, turns[2]), rewindMarker(45, 30, 3),
    ]
    // A full replace after reloading older history must apply both windows.
    builder.replace({ nodes, timeline: timeline(turns) })
    expect(visibleOrder(builder)).toEqual(['user:10'])
    builder.apply({ upserts: [userNode(50, turns[3])], timeline: timeline(turns) })
    expect(visibleOrder(builder)).toEqual(['user:10', 'user:50'])
  })
})
