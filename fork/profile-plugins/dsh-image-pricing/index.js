/**
 * @idris/dsh-image-pricing — measured per-image token prices for the local
 * llama-swap route, so DSH's token meter stops pricing history images as
 * tiny JSON references.
 *
 * Root cause fixed (2026-12-23): the pi-ai adapter declares no
 * `imageRequestPricing`, so ctx.tokenMeter priced every image at the fixed
 * heuristic (~free) while the gateway charged real vision tokens. Pressure
 * compaction therefore never fired on image-heavy history and sessions died
 * at the window wall. This plugin wraps
 * `ctx.llm.imageRequestPricing` for the `local` provider only and returns
 * prices measured against the real engines (llm-control\image-pricing-
 * 20261223\measure-*.json): usage.prompt_tokens deltas vs a text-only
 * baseline, one model resident at a time, at five pixel sizes. All four
 * models were linear at 2 images, so per-image pricing is exact there.
 *
 * Pricing is by pixel area, always rounding UP to the next measured tier
 * (never undercharges between tiers); above the 4,194,304-pixel budget the
 * pi-ai adapter projects to, cost scales by whole cap multiples. Aliases
 * (subagent/delegate) share their main model's vision tower, so they share
 * its table. Unknown models fall through to the adapter (undefined ->
 * heuristic), and the gateway's flat-maximum preflight stays the hard
 * admission wall either way. The wrapper restores the original method on
 * disposal.
 */
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name. */
const name = "image-pricing";
/** Services required by this plugin. */
const inject = ["llm"];
/** Loader schema. */
const Config = z.object({
	enabled: z.boolean().default(true),
	/** Provider route to price (the llama-swap route). */
	provider: z.string().default("local"),
});

/** Pixel budget the pi-ai adapter projects images to before sending. */
const CAP_AREA = 4194304; // 2048 x 2048

/**
 * Measured [pixel area, visual tokens] tiers, ascending. Charge = first
 * tier whose area covers the image (round up, never under).
 */
const PRICING = {
	"qwen4-35b-a3b": [[65536, 66], [262144, 258], [786432, 770], [1421280, 1396], [4194304, 4098]],
	"qwen4-35b-a3b-subagent": [[65536, 66], [262144, 258], [786432, 770], [1421280, 1396], [4194304, 4098]],
	"muse-glimmer": [[65536, 102], [262144, 363], [786432, 974], [1421280, 1835], [4194304, 4098]],
	"muse-glimmer-subagent": [[65536, 102], [262144, 363], [786432, 974], [1421280, 1835], [4194304, 4098]],
	"muse-glimmer-delegate": [[65536, 102], [262144, 363], [786432, 974], [1421280, 1835], [4194304, 4098]],
	"mistral-5-nano": [[65536, 110], [262144, 380], [786432, 1064], [1421280, 1872], [4194304, 3080]],
	"mistral-5-nano-subagent": [[65536, 110], [262144, 380], [786432, 1064], [1421280, 1872], [4194304, 3080]],
	"deepseek-v4.1-flash-1214": [[65536, 185], [262144, 185], [786432, 453], [1421280, 835], [4194304, 995]],
};

/** Visual tokens for one image of the given intrinsic dimensions. */
function costFor(model, width, height) {
	const tiers = PRICING[model];
	if (!tiers) return undefined;
	if (!(width > 0) || !(height > 0)) return tiers[tiers.length - 1][1]; // unknown size: charge the max
	const area = width * height;
	for (const [tierArea, cost] of tiers) {
		if (area <= tierArea) return cost;
	}
	return Math.ceil(area / CAP_AREA) * tiers[tiers.length - 1][1];
}

/** Build the LlmImageRequestPricing for one model from the measured tiers. */
function makePricing(model) {
	return {
		priceImages(images) {
			return images.map((block) => {
				if (block?.offloaded === true) {
					return { visualTokens: 0, text: "[image offloaded]" };
				}
				const ref = block?.attachment ?? {};
				const cost = costFor(model, ref.width, ref.height);
				return {
					visualTokens: cost ?? 0,
					text: `[image ${ref.attachmentId ?? "unknown"} ${ref.width ?? "?"}x${ref.height ?? "?"}]`,
				};
			});
		},
	};
}

function apply(ctx, config) {
	if (!config.enabled) return;
	const llm = ctx.llm;
	if (!llm || typeof llm.imageRequestPricing !== "function") return;
	const original = llm.imageRequestPricing;
	llm.imageRequestPricing = (provider, model) => {
		if (provider === config.provider && PRICING[model]) return makePricing(model);
		return original.call(llm, provider, model);
	};
	ctx.effect(() => {
		llm.imageRequestPricing = original;
	}, "image-pricing.wrap");
}

export { Config, apply, inject, name, PRICING, costFor, makePricing };
