/**
 * Pure folds for durable provider-reported token usage and context occupancy.
 */

import { z } from 'zod'
import { lastAssistantStreamChunk, type ImageBlock, type LlmImageRequestPricing, type Message, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { deriveEventMessage, isSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ContextPressureProjection, TokenUsageProjection } from './projection.ts'
import { foldSurfaceProjection } from './surface-projection.ts'
import { analyzeNode, type MeterSurfaceNode } from './surface-fold.ts'
import { priceSurface } from './route-pricing.ts'
import { estimateMessage } from './estimate.ts'

const tokenCount = z.number().int().nonnegative()

const zeroBuckets = (): TokenUsageProjection => ({
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

const bucketsFrom = (usage: TokenUsage): TokenUsageProjection => ({
  uncachedInputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  cacheReadTokens: usage.cacheReadTokens ?? 0,
  cacheWriteTokens: usage.cacheWriteTokens ?? 0,
})

const bucketsEqual = (left: TokenUsageProjection, right: TokenUsageProjection): boolean =>
  left.uncachedInputTokens === right.uncachedInputTokens
  && left.outputTokens === right.outputTokens
  && left.cacheReadTokens === right.cacheReadTokens
  && left.cacheWriteTokens === right.cacheWriteTokens

const addReplacing = (
  totals: TokenUsageProjection,
  previous: TokenUsageProjection | undefined,
  next: TokenUsageProjection,
): TokenUsageProjection => ({
  uncachedInputTokens: totals.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + next.uncachedInputTokens,
  outputTokens: totals.outputTokens - (previous?.outputTokens ?? 0) + next.outputTokens,
  cacheReadTokens: totals.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + next.cacheReadTokens,
  cacheWriteTokens: totals.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
})

const projectionSchema = z.object({
  uncachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
}).strict()

/**
 * The token-usage unit's state schema — the one definition of the state
 * shape; the state type is inferred from it.
 */
const tokenUsageStateSchema = z.object({
  totals: projectionSchema,
  last: z.object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    buckets: projectionSchema,
  }).nullable(),
}).strict()

type TokenUsageState = z.infer<typeof tokenUsageStateSchema>

const pressureSchema: z.ZodType<ContextPressureProjection> = z.object({
  pressureTokens: z.number().int().nonnegative().optional(),
  projectedTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
}).strict().transform(({ pressureTokens, projectedTokens, contextWindow }) => ({
  ...pressureTokens === undefined ? {} : { pressureTokens },
  ...projectedTokens === undefined ? {} : { projectedTokens },
  ...contextWindow === undefined ? {} : { contextWindow },
}))

/** Prompt-side pressure of one request: input plus cache traffic, no output. */
const pressureFrom = (usage: TokenUsage): number =>
  usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)

/** The usage one durable Assistant settlement reports for its attempt, if any. */
function usageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    tokenUsage: TokenUsageState
    contextPressure: ContextPressureState
  }
}

/** The context-pressure state schema and source of its inferred type. */
const contextPressureStateSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  pressureTokens: z.number().int().nonnegative().optional(),
  surfaceTokens: z.number().int().nonnegative(),
  sampledSurfaceTokens: z.number().int().nonnegative().optional(),
  claim: z.object({
    start: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
    end: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
    tokens: z.number().int().nonnegative(),
  }).optional(),
}).strict()

type ContextPressureState = z.infer<typeof contextPressureStateSchema>

/**
 * Token-meter's session projection unit.
 *
 * Each v2 Assistant settlement contributes the last usage sample embedded in
 * its stream. `llm/retry-started` closes the replacement slot so the retried
 * attempt adds to the total.
 */
export const tokenUsageProjectionDefinition = {
  key: 'tokenUsage',
  stateVersion: 2,
  stateSchema: tokenUsageStateSchema,
  init: () => ({ totals: zeroBuckets(), last: null }),
  apply: (state, event) => {
    if (event.type === 'llm/retry-started') {
      return state.last?.turn === event.data.turn && state.last.step === event.data.step
        ? { ...state, last: null }
        : state
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') {
      return state
    }
    const sample = usageOf(event)
    if (sample === undefined) return state
    const { turn, step } = event.data
    const usage: TokenUsage = sample

    const buckets = bucketsFrom(usage)
    const previous = state.last !== null
      && state.last.turn === turn
      && state.last.step === step
      ? state.last.buckets
      : undefined
    if (previous !== undefined && bucketsEqual(previous, buckets)) return state

    return {
      totals: addReplacing(state.totals, previous, buckets),
      last: { turn, step, buckets },
    }
  },
  wire: { viewSchema: projectionSchema, view: state => state.totals },
} satisfies ProjectionDefinition<'tokenUsage', TokenUsageState>

/**
 * Token-meter's context-occupancy projection unit.
 *
 * Independent last-wins slots: the newest usage sample supplies the provider
 * numerator, the newest `request/context` record the denominator. Both are
 * whole values, so replay order alone decides the result and no cross-field
 * consistency is claimed — the pair is explicitly not one atomic request
 * observation (see {@link ContextPressureProjection}).
 *
 * `pressureTokens` is prompt-side only, so it holds still while a turn streams
 * and steps forward once the next request reports its usage. Because nothing
 * but a request reports usage, it also cannot see a compaction: the fold
 * therefore carries a running surface total alongside it and publishes
 * `projectedTokens` — the sample plus the surface's signed movement since it
 * was taken — so occupancy answers for the next request rather than the last
 * one. The total rides {@link foldSurfaceProjection}, so the state stays O(1)
 * and a replacement shrinks it by its logged shadow price. A replacement
 * without a claim preserves the previous total. A usage sample is stamped
 * BEFORE the same event joins the surface, so an `assistant/message` anchors
 * against the surface its own request saw.
 */
export const contextPressureProjectionDefinition = {
  key: 'contextPressure',
  stateVersion: 5,
  stateSchema: contextPressureStateSchema,
  init: () => ({ surfaceTokens: 0 }),
  apply: (state, event) => {
    const fold = foldSurfaceProjection(state.claim, event)
    let next = state
    if (event.type === 'request/context') {
      const contextWindow = event.data.contextWindow
      if (contextWindow !== state.contextWindow) {
        if (contextWindow !== undefined) {
          next = { ...next, contextWindow }
        } else {
          const { contextWindow: _removed, ...withoutContextWindow } = next
          next = withoutContextWindow
        }
      }
    }
    const usage = usageOf(event)
    if (usage !== undefined) {
      const pressureTokens = pressureFrom(usage)
      if (pressureTokens !== next.pressureTokens || next.sampledSurfaceTokens !== next.surfaceTokens) {
        next = { ...next, pressureTokens, sampledSurfaceTokens: next.surfaceTokens }
      }
    }
    if (fold.deltaTokens !== 0) {
      next = { ...next, surfaceTokens: next.surfaceTokens + fold.deltaTokens }
    }
    // A defined fold.claim is always freshly built, so presence decides claim
    // bookkeeping: no claim before or after this event leaves `next` as is.
    if (state.claim === undefined && fold.claim === undefined) return next
    const { claim: _expired, ...withoutClaim } = next
    return fold.claim === undefined ? withoutClaim : { ...withoutClaim, claim: fold.claim }
  },
  wire: {
    viewSchema: pressureSchema,
    view: ({ contextWindow, pressureTokens, surfaceTokens, sampledSurfaceTokens }) => ({
      ...contextWindow === undefined ? {} : { contextWindow },
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...pressureTokens === undefined || sampledSurfaceTokens === undefined
        ? {}
        : { projectedTokens: Math.max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens) },
    }),
  },
} satisfies ProjectionDefinition<'contextPressure', ContextPressureState>

/** Synchronous route pricing used by the route-aware occupancy projection. */
export interface ContextPressurePricing {
  imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined
}

interface RouteImageNode {
  readonly seq: SessionSeq
  readonly heuristicTokens: number
  readonly imageStructuralTokens: number
  readonly imageFreeTokens: number
  readonly images: readonly ImageBlock[]
}

interface RouteClaim {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly tokens: number
  readonly imageHeuristicTokens: number
  readonly imageTokens: number
  readonly seqs: SessionSeq[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0
}

function isImageAttachment(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.attachmentId === 'string'
    && typeof value.mediaType === 'string'
    && isNonNegativeInteger(value.bytes)
    && isPositiveInteger(value.width)
    && isPositiveInteger(value.height)
    && (value.name === undefined || typeof value.name === 'string')
    && (value.originalDimensions === undefined || (
      isRecord(value.originalDimensions)
      && isPositiveInteger(value.originalDimensions.width)
      && isPositiveInteger(value.originalDimensions.height)
    ))
}

function isImageBlock(value: unknown): value is ImageBlock {
  return isRecord(value)
    && value.type === 'image'
    && isImageAttachment(value.attachment)
    && (value.offloaded === undefined || value.offloaded === true)
}

function isRouteImageNode(value: unknown): value is RouteImageNode {
  return isRecord(value)
    && isNonNegativeInteger(value.seq)
    && isNonNegativeInteger(value.heuristicTokens)
    && isNonNegativeInteger(value.imageStructuralTokens)
    && isNonNegativeInteger(value.imageFreeTokens)
    && Array.isArray(value.images)
    && value.images.every(isImageBlock)
}

const routeImageNodeSchema: z.ZodType<RouteImageNode> = z.custom<RouteImageNode>(isRouteImageNode)
const routeSeqSchema = z.number().int().nonnegative().transform(SessionSeq)
const routeClaimSchema = z.object({
  start: routeSeqSchema,
  end: routeSeqSchema,
  tokens: tokenCount,
  imageHeuristicTokens: tokenCount,
  imageTokens: tokenCount,
  seqs: z.array(routeSeqSchema),
}).strict()
const routeSchema = z.object({ provider: z.string(), model: z.string() }).strict()
const routePressureSchema: z.ZodType<ContextPressureProjection> = z.object({
  pressureTokens: tokenCount.optional(),
  projectedTokens: tokenCount.optional(),
  contextWindow: z.number().int().positive().optional(),
  imageTokens: tokenCount.optional(),
  imageHeuristicTokens: tokenCount.optional(),
}).strict().transform(({ pressureTokens, projectedTokens, contextWindow, imageTokens, imageHeuristicTokens }) => ({
  ...pressureTokens === undefined ? {} : { pressureTokens },
  ...projectedTokens === undefined ? {} : { projectedTokens },
  ...contextWindow === undefined ? {} : { contextWindow },
  ...imageTokens === undefined ? {} : { imageTokens },
  ...imageHeuristicTokens === undefined ? {} : { imageHeuristicTokens },
}))
const routeContextPressureStateSchema = contextPressureStateSchema.extend({
  routeSurfaceTokens: tokenCount,
  sampledRouteSurfaceTokens: tokenCount.optional(),
  route: routeSchema.optional(),
  routeImages: z.record(z.string(), routeImageNodeSchema),
  routeClaim: routeClaimSchema.optional(),
  imageHeuristicTokens: tokenCount,
  imageTokens: tokenCount,
})

export type RouteContextPressureState = z.infer<typeof routeContextPressureStateSchema>

type Route = RouteContextPressureState['route']

function sameRoute(left: Route, right: Route): boolean {
  return left?.provider === right?.provider && left?.model === right?.model
}

function withoutImages(message: Message): Message {
  return { ...message, content: message.content.filter(block => block.type !== 'image') }
}

/**
 * Route-aware occupancy projection. The existing heuristic fold remains the
 * source of provider anchoring and shadow-claim lifecycle; this unit adds the
 * route-priced surface and the image composition needed by the status UI.
 */
export function createContextPressureProjectionDefinition(
  pricing?: ContextPressurePricing,
) {
  const routePrice = (route: Route, node: RouteImageNode): number => {
    const imagePricing = route === undefined
      ? undefined
      : pricing?.imageRequestPricing(route.provider, route.model)
    return priceSurface([{
      seq: node.seq,
      heuristicTokens: node.heuristicTokens,
      imageStructuralTokens: node.imageStructuralTokens,
      fileStructuralTokens: 0,
      images: node.images,
      files: [],
    }], imagePricing).nodes[0]!.tokens
  }

  const routeNode = (seq: SessionSeq, message: Message): RouteImageNode | undefined => {
    const node: MeterSurfaceNode = analyzeNode(seq, message)
    if (node.images.length === 0) return undefined
    return {
      seq: node.seq,
      heuristicTokens: node.heuristicTokens,
      imageStructuralTokens: node.imageStructuralTokens,
      imageFreeTokens: estimateMessage(withoutImages(message)),
      images: node.images,
    }
  }

  const imageContribution = (route: Route, node: RouteImageNode): number =>
    routePrice(route, node) - node.imageFreeTokens

  const repriceRoute = (state: RouteContextPressureState, route: Route): RouteContextPressureState => {
    if (sameRoute(state.route, route)) return state
    let routeSurfaceTokens = state.routeSurfaceTokens
    let imageTokens = state.imageTokens
    for (const node of Object.values(state.routeImages)) {
      routeSurfaceTokens += routePrice(route, node) - routePrice(state.route, node)
      imageTokens += imageContribution(route, node) - imageContribution(state.route, node)
    }
    return { ...state, route, routeSurfaceTokens, imageTokens }
  }

  const applyOffload = (state: RouteContextPressureState, event: SessionEvent<'image/offload'>): RouteContextPressureState => {
    const targets = new Map(event.data.targets.map(target => [String(target.seq), new Set(target.imageIndexes)]))
    let routeSurfaceTokens = state.routeSurfaceTokens
    let imageTokens = state.imageTokens
    let routeImages = state.routeImages
    let changed = false
    for (const [seq, indexes] of targets) {
      const node = routeImages[seq]
      if (node === undefined) continue
      const updated: RouteImageNode = {
        ...node,
        images: node.images.map((image, index) => indexes.has(index) ? { ...image, offloaded: true as const } : image),
      }
      routeSurfaceTokens += routePrice(state.route, updated) - routePrice(state.route, node)
      imageTokens += imageContribution(state.route, updated) - imageContribution(state.route, node)
      if (routeImages === state.routeImages) routeImages = { ...routeImages }
      routeImages[seq] = updated
      changed = true
    }
    return changed ? { ...state, routeSurfaceTokens, imageTokens, routeImages } : state
  }

  const shadowClaim = (state: RouteContextPressureState, event: SessionEvent<'compaction/summary' | 'compaction/prune'>): RouteClaim => {
    let tokens = event.data.shadowedTokenCount
    let imageHeuristicTokens = 0
    let imageTokens = 0
    for (const seq of event.data.shadowedSeqs) {
      const node = state.routeImages[String(seq)]
      if (node === undefined) continue
      imageHeuristicTokens += node.imageStructuralTokens
      imageTokens += imageContribution(state.route, node)
      tokens += imageContribution(state.route, node) - node.imageStructuralTokens
    }
    return {
      start: event.data.shadowedRange.start,
      end: event.data.shadowedRange.end,
      tokens,
      imageHeuristicTokens,
      imageTokens,
      seqs: [...event.data.shadowedSeqs],
    }
  }

  const applySurface = (state: RouteContextPressureState, event: SessionEvent): RouteContextPressureState => {
    if (!isSurfaceEvent(event)) return state
    const message = deriveEventMessage(event)
    const node = message === null ? undefined : routeNode(event.seq, message)
    const nextRouteTokens = message === null
      ? 0
      : node === undefined ? estimateMessage(message) : routePrice(state.route, node)
    if (event.surfaceOp === 'append') {
      return {
        ...state,
        routeSurfaceTokens: state.routeSurfaceTokens + nextRouteTokens,
        routeImages: node === undefined ? state.routeImages : { ...state.routeImages, [String(event.seq)]: node },
        imageHeuristicTokens: state.imageHeuristicTokens + (node?.imageStructuralTokens ?? 0),
        imageTokens: state.imageTokens + (node === undefined ? 0 : imageContribution(state.route, node)),
      }
    }
    if (state.claim === undefined) return state
    const claim: RouteClaim = state.routeClaim ?? {
      start: state.claim.start,
      end: state.claim.end,
      tokens: state.claim.tokens,
      imageHeuristicTokens: 0,
      imageTokens: 0,
      seqs: [],
    }
    const routeImages = { ...state.routeImages }
    for (const seq of claim.seqs) delete routeImages[String(seq)]
    if (node !== undefined) routeImages[String(event.seq)] = node
    return {
      ...state,
      routeSurfaceTokens: state.routeSurfaceTokens - claim.tokens + nextRouteTokens,
      routeImages,
      imageHeuristicTokens: state.imageHeuristicTokens - claim.imageHeuristicTokens + (node?.imageStructuralTokens ?? 0),
      imageTokens: state.imageTokens - claim.imageTokens + (node === undefined ? 0 : imageContribution(state.route, node)),
    }
  }

  return {
    key: 'contextPressure',
    stateSchema: routeContextPressureStateSchema,
    stateVersion: 6,
    init: () => ({
      ...contextPressureProjectionDefinition.init(),
      routeSurfaceTokens: 0,
      routeImages: {},
      imageHeuristicTokens: 0,
      imageTokens: 0,
    }),
    apply: (state, event) => {
      const baseState: ContextPressureState = {
        contextWindow: state.contextWindow,
        pressureTokens: state.pressureTokens,
        surfaceTokens: state.surfaceTokens,
        sampledSurfaceTokens: state.sampledSurfaceTokens,
        claim: state.claim,
      }
      const heuristicNext = contextPressureProjectionDefinition.apply(baseState, event)
      const nextClaim = foldSurfaceProjection(state.claim, event).claim
      const withRouteFields = (heuristic: ContextPressureState, route: RouteContextPressureState): RouteContextPressureState => ({
        ...heuristic,
        routeSurfaceTokens: route.routeSurfaceTokens,
        sampledRouteSurfaceTokens: route.sampledRouteSurfaceTokens,
        route: route.route,
        routeImages: route.routeImages,
        routeClaim: route.routeClaim,
        imageHeuristicTokens: route.imageHeuristicTokens,
        imageTokens: route.imageTokens,
      })
      let routeNext = state
      if (event.type === 'request/header') {
        const route = event.data.header.config === undefined ? undefined : {
          provider: event.data.header.config.provider,
          model: event.data.header.config.model,
        }
        routeNext = repriceRoute(routeNext, route)
      }
      if (event.type === 'image/offload') routeNext = applyOffload(routeNext, event)
      if (usageOf(event) !== undefined
        && (heuristicNext.pressureTokens !== state.pressureTokens
          || heuristicNext.sampledSurfaceTokens !== state.sampledSurfaceTokens)) {
        routeNext = { ...routeNext, sampledRouteSurfaceTokens: routeNext.routeSurfaceTokens }
      }
      routeNext = applySurface(routeNext, event)
      if (nextClaim !== undefined) {
        if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
          routeNext = { ...routeNext, routeClaim: shadowClaim(routeNext, event) }
        }
      } else if (state.routeClaim !== undefined) {
        routeNext = { ...routeNext, routeClaim: undefined }
      }
      if (routeNext === state && heuristicNext === baseState) return state
      if (routeNext === state) return plainState(withRouteFields(heuristicNext, state))
      if (heuristicNext === baseState) return plainState(routeNext)
      return plainState(withRouteFields(heuristicNext, routeNext))
    },
    wire: {
      viewSchema: routePressureSchema,
      view: ({ contextWindow, pressureTokens, routeSurfaceTokens, sampledRouteSurfaceTokens, imageTokens, imageHeuristicTokens }) => ({
        ...contextWindow === undefined ? {} : { contextWindow },
        ...pressureTokens === undefined ? {} : { pressureTokens },
        ...pressureTokens === undefined || sampledRouteSurfaceTokens === undefined
          ? {}
          : {
            projectedTokens: Math.max(0, pressureTokens + routeSurfaceTokens - sampledRouteSurfaceTokens),
            ...imageTokens > 0 ? { imageTokens } : {},
            ...imageHeuristicTokens > 0 ? { imageHeuristicTokens } : {},
          },
      }),
    },
  } satisfies ProjectionDefinition<'contextPressure', RouteContextPressureState>
}

/**
 * The state without the fields that hold nothing. The checkpoint cache takes plain JSON only: one `undefined` in it and the
 * whole session is not saved any more, so after a restart the session list takes it for empty and hides it.
 */
function plainState(state: RouteContextPressureState): RouteContextPressureState {
  return Object.fromEntries(Object.entries(state).filter(([, value]) => value !== undefined)) as unknown as RouteContextPressureState
}

export const routeContextPressureProjectionDefinition = createContextPressureProjectionDefinition()
