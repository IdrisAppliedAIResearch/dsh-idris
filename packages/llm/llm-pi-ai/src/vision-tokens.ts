/**
 * Per-model visual-token estimation for local pi-ai routes.
 *
 * The token meter prices retained images through
 * `LlmAdapter.imageRequestPricing`. A generic pi-ai route serves many vision
 * models, and each encoder counts an image differently, so one number cannot
 * represent all of them. This module maps a route's model id to the
 * vision-token rule documented — or measured — for that model family, and
 * prices every retained occurrence at the dimensions the request actually
 * sends. An occurrence the surface marks offloaded prices as its placeholder
 * text, exactly as request serialization represents it.
 *
 * Basis for each rule, kept beside it so it can be re-verified:
 * - `mistral*` — Basalt 0.11.0 `docs/models/mistral5.md`: Pixtral, 14px
 *   patches merged 2x2 into 28px cells, longest side capped at 1,540px, one
 *   `[IMG_BREAK]` closing each image row plus `[IMG_END]`. The doc's worked
 *   examples (448x336 -> 192 rows + 12 breaks; 1,316x1,080 -> ~1,900) match
 *   this geometry. Exact.
 * - `qwen4*` — Basalt 0.11.0 `docs/models/qwen4-35b-a3b.md`: 64..16,384
 *   merged tokens, processor `longest_edge` 16,777,216px. Qwen2-VL geometry:
 *   28px effective cells, dimensions rounded to the nearest whole cell.
 *   Estimated from documented geometry, not a measured encode.
 * - `muse*` — Basalt 0.11.0 `docs/models/museglimmer.md`: Meta's processor,
 *   cells of 56px. Estimated from documented geometry, not a measured encode.
 * - `deepseek*` (strata-dsv41) — measured in
 *   `llm-control/logs/dsv41-vision-results.json`: 14px patches downsampled
 *   3:1 into 42px cells, `span = n_h * (n_w + 1) + 2`, capped at 1,024 tokens
 *   with larger images downscaled to fit. Exact; the formula was verified
 *   against six measured resolutions (336..1302px).
 * - any other vision-capable model — a conservative 28px-cell fallback, so
 *   the meter never under-reports an encoder it has no rule for.
 *
 * These numbers feed the context meter's composition only. Provider usage
 * remains the authoritative anchor for completed requests.
 *
 * @module dsh-llm-pi-ai/vision-tokens
 */

import { offloadedImageText, requestImageHandleText } from '@deepseek-ai/dsh-llm'
import type {
  ImageAttachmentAccess,
  ImageBlock,
  LlmImageRequestPrice,
  LlmImageRequestPricing,
} from '@deepseek-ai/dsh-llm'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

/** Visual tokens one image of the given request dimensions costs. */
type VisualTokenEstimator = (width: number, height: number) => number

/**
 * Mistral Pixtral: 28px cells (14px patch merged 2x2), longest side capped at
 * 1,540px, one `[IMG_BREAK]` per image row plus `[IMG_END]`.
 */
const MISTRAL_MAX_SIDE = 1540
const MISTRAL_CELL = 28
function mistralVisualTokens(width: number, height: number): number {
  const longest = Math.max(width, height)
  const scale = longest > MISTRAL_MAX_SIDE ? MISTRAL_MAX_SIDE / longest : 1
  const cellsWide = Math.max(1, Math.ceil(Math.round(width * scale) / MISTRAL_CELL))
  const cellsHigh = Math.max(1, Math.ceil(Math.round(height * scale) / MISTRAL_CELL))
  return cellsWide * cellsHigh + cellsHigh + 1
}

/**
 * Qwen4 (Qwen2-VL geometry): 28px effective cells, dimensions rounded to the
 * nearest whole cell, bounded to the processor's 64..16,384 merged-token range.
 */
const QWEN_CELL = 28
const QWEN_MIN_TOKENS = 64
const QWEN_MAX_TOKENS = 16384
function qwenVisualTokens(width: number, height: number): number {
  const cells = Math.max(1, Math.round(width / QWEN_CELL)) * Math.max(1, Math.round(height / QWEN_CELL))
  return Math.min(QWEN_MAX_TOKENS, Math.max(QWEN_MIN_TOKENS, cells))
}

/** Muse Glimmer (Meta's processor): cells of 56px. */
const MUSE_CELL = 56
function museVisualTokens(width: number, height: number): number {
  return Math.max(1, Math.ceil(width / MUSE_CELL)) * Math.max(1, Math.ceil(height / MUSE_CELL))
}

/**
 * DeepSeek-V4.1 / strata-dsv41: 42px cells (14px patch downsampled 3:1),
 * `span = n_h * (n_w + 1) + 2`, capped at 1,024 tokens. Larger images are
 * downscaled, aspect preserved, until the span fits the cap.
 */
const DEEPSEEK_CELL = 42
const DEEPSEEK_MAX_TOKENS = 1024
function deepSeekVisualTokens(width: number, height: number): number {
  const span = (cellsHigh: number, cellsWide: number): number => cellsHigh * (cellsWide + 1) + 2
  const cells = (length: number): number => Math.max(1, Math.round(length / DEEPSEEK_CELL))
  const tokensFor = (w: number, h: number): number => span(cells(h), cells(w))
  const native = tokensFor(width, height)
  if (native <= DEEPSEEK_MAX_TOKENS) return native
  let low = 0
  let high = 1
  let best = 0
  for (let iteration = 0; iteration < 48; iteration += 1) {
    const mid = (low + high) / 2
    const tokens = tokensFor(Math.max(DEEPSEEK_CELL, width * mid), Math.max(DEEPSEEK_CELL, height * mid))
    if (tokens <= DEEPSEEK_MAX_TOKENS) {
      best = tokens
      low = mid
    } else {
      high = mid
    }
  }
  return best
}

/** Conservative fallback for a vision model with no documented rule. */
const FALLBACK_CELL = 28
const FALLBACK_MAX_TOKENS = 4096
function fallbackVisualTokens(width: number, height: number): number {
  const cells = Math.max(1, Math.ceil(width / FALLBACK_CELL)) * Math.max(1, Math.ceil(height / FALLBACK_CELL))
  return Math.min(FALLBACK_MAX_TOKENS, cells)
}

/** Resolve the model family's estimator, or undefined for an unknown family. */
function resolveEstimator(modelId: string): VisualTokenEstimator | undefined {
  const id = modelId.toLowerCase()
  if (id.startsWith('mistral')) return mistralVisualTokens
  if (id.startsWith('qwen4')) return qwenVisualTokens
  if (id.startsWith('muse')) return museVisualTokens
  if (id.startsWith('deepseek')) return deepSeekVisualTokens
  return undefined
}

/** Inputs the adapter supplies to build one route's image pricing. */
export interface PiAiVisionPricingOptions {
  /** Exact model id from the request route; selects the family rule. */
  modelId: string
  /** Route total-pixel budget the request image is resized within. */
  pixelBudget: number
  /** Route encoded-byte target carried on the request-image handle. */
  maxBytes: number
  /** Current execution-world path resolution shared with request serialization. */
  resolveAccess?: (ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
}

/**
 * Build the synchronous per-occurrence image pricing one local vision route
 * charges. A retained occurrence prices at its request dimensions under the
 * family rule plus the model-visible handle text; an offloaded occurrence
 * prices as placeholder text with no visual tokens.
 */
export function piAiVisionImagePricing(options: PiAiVisionPricingOptions): LlmImageRequestPricing {
  const estimator = resolveEstimator(options.modelId) ?? fallbackVisualTokens
  return {
    priceImages: (images: readonly ImageBlock[]): readonly LlmImageRequestPrice[] => images.map(
      ({ attachment: ref, offloaded }) => {
        if (offloaded === true) {
          return { visualTokens: 0, text: offloadedImageText(ref, options.resolveAccess?.(ref)) }
        }
        const target = {
          ...requestImageDimensions(ref.width, ref.height, options.pixelBudget),
          maxBytes: options.maxBytes,
        }
        return {
          visualTokens: estimator(target.width, target.height),
          text: requestImageHandleText(ref, target, options.resolveAccess?.(ref)),
        }
      },
    ),
  }
}