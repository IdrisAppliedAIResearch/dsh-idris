import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { piAiVisionImagePricing } from '../src/vision-tokens.ts'

/** Route budgets matching the local profile defaults; large enough that these test images are not resized. */
const PIXEL_BUDGET = 2048 * 2048
const MAX_BYTES = 1024 * 1024

function imageRef(width: number, height: number): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
    mediaType: 'image/jpeg',
    bytes: 1000,
    width,
    height,
    name: 'test.jpeg',
  }
}

function visualTokens(modelId: string, width: number, height: number): number {
  const pricing = piAiVisionImagePricing({ modelId, pixelBudget: PIXEL_BUDGET, maxBytes: MAX_BYTES })
  const [price] = pricing.priceImages([{ type: 'image', attachment: imageRef(width, height) }])
  return price!.visualTokens
}

describe('pi-ai per-model vision tokens', () => {
  it('prices the Mistral Pixtral geometry for the reported full-size attachments', () => {
    // 1170x2532: longest side capped to 1540 -> ~712x1540 -> 26x55 cells + 55 row breaks + [IMG_END].
    expect(visualTokens('mistral-5-nano', 1170, 2532)).toBe(26 * 55 + 55 + 1)
    // 2364x1773: longest side capped to 1540 -> 1540x1155 -> 55x42 cells + 42 row breaks + [IMG_END].
    expect(visualTokens('mistral-5-nano', 2364, 1773)).toBe(55 * 42 + 42 + 1)
  })

  it('reproduces the Mistral doc worked example (448x336 -> 192 rows + 12 breaks)', () => {
    expect(visualTokens('mistral-5-nano', 448, 336)).toBe(192 + 12 + 1)
  })

  it('keeps the two reported attachments in the thousands, not the JSON-reference count', () => {
    const total = visualTokens('mistral-5-nano', 1170, 2532) + visualTokens('mistral-5-nano', 2364, 1773)
    expect(total).toBeGreaterThan(3000)
  })

  it('prices Qwen4 inside the documented 64..16,384 merged-token range', () => {
    const tokens = visualTokens('qwen4-35b-a3b', 1170, 2532)
    expect(tokens).toBeGreaterThanOrEqual(64)
    expect(tokens).toBeLessThanOrEqual(16384)
  })

  it('matches the measured DeepSeek strata span for small sizes and caps large ones', () => {
    // Measured in llm-control/logs/dsv41-vision-results.json: span = n_h*(n_w+1)+2 over 42px cells.
    expect(visualTokens('deepseek-v4.1-flash-1214', 336, 336)).toBe(74)
    expect(visualTokens('deepseek-v4.1-flash-1214', 504, 504)).toBe(158)
    expect(visualTokens('deepseek-v4.1-flash-1214', 672, 672)).toBe(274)
    // A full-size photo exceeds the cap natively and is downscaled to fit.
    expect(visualTokens('deepseek-v4.1-flash-1214', 2364, 1773)).toBeLessThanOrEqual(1024)
  })

  it('prices Muse Glimmer at 56px cells', () => {
    expect(visualTokens('muse-glimmer-1.5-30b', 1120, 1120)).toBe(20 * 20)
  })

  it('prices an offloaded occurrence as placeholder text with no visual tokens', () => {
    const pricing = piAiVisionImagePricing({ modelId: 'mistral-5-nano', pixelBudget: PIXEL_BUDGET, maxBytes: MAX_BYTES })
    const [price] = pricing.priceImages([{ type: 'image', attachment: imageRef(1170, 2532), offloaded: true }])
    expect(price!.visualTokens).toBe(0)
    expect(price!.text).toContain('image omitted')
  })

  it('includes the model-visible request handle text for a retained occurrence', () => {
    const pricing = piAiVisionImagePricing({ modelId: 'qwen4-35b-a3b', pixelBudget: PIXEL_BUDGET, maxBytes: MAX_BYTES })
    const [price] = pricing.priceImages([{ type: 'image', attachment: imageRef(1170, 2532) }])
    expect(price!.text).toContain('request preview')
  })

  it('falls back to a conservative estimate for an unknown vision model', () => {
    expect(visualTokens('some-unknown-vlm', 1170, 2532)).toBeGreaterThan(0)
  })
})