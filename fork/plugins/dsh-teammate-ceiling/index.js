/**
 * @idris/dsh-teammate-ceiling — forced 232K ceiling for Agent Teams teammates.
 *
 * `spawn_teammate` has no model parameter: fresh teammates would otherwise
 * inherit the lead's full route. This plugin wraps `ctx.subagents.startActivation`
 * and binds fresh teammates to the supported lead's 232,000-token subagent entry:
 * Muse Glimmer uses local/muse-glimmer-subagent, and Mistral 5 Nano uses
 * local/mistral-5-nano-subagent. Only those two lead routes may use Agent Teams.
 *
 * Deterministic binding (decideLaunch): fresh team spawns are auto-bound;
 * tool spawns from either supported lead must name the same ceiling entry
 * explicitly. Fork spawns and unsupported team leads fail closed. The
 * marked delegate_muse 300K relay exception remains intact.
 *
 * The wrapper restores the original method on disposal. Providerless
 * products (no `subagents` service) mount it as a no-op.
 */
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name. */
const name = "teammate-ceiling";
/** Services required by this plugin. */
const inject = ["subagents"];
/** Loader schema. */
const Config = z.object({
	enabled: z.boolean().default(true),
	/** Lead model that triggers binding. */
	mainModel: z.string().default("muse-glimmer"),
	/** Entry teammates are bound to on a Muse Glimmer lead. */
	teammateModel: z.string().default("muse-glimmer-subagent"),
	/** Entry teammates are bound to on a Mistral 5 Nano lead. */
	nanoTeammateModel: z.string().default("mistral-5-nano-subagent"),
	/** Entry delegate_muse workers launch on (300,000 ceiling). */
	delegateModel: z.string().default("muse-glimmer-delegate"),
	delegateProvider: z.string().default("local"),
	teammateProvider: z.string().default("local"),
	/** Subagent provider used for fresh team spawns. */
	spawnProvider: z.string().default("spawn"),
});

/**
 * Resolve a parent agent's routed model id, or undefined when undetectable.
 * Mirrors how compaction-basic reads the request header for maxTokens.
 */
function parentModelOf(parent) {
	try {
		const config = parent?.session?.requestHeader?.()?.config;
		return typeof config?.model === "string" && config.model.length > 0 ? config.model : void 0;
	} catch {
		return void 0;
	}
}

/** The only lead routes allowed to use Agent Teams. */
const TEAMMATE_LEAD_MODELS = new Set(["muse-glimmer", "mistral-5-nano"]);

/** Return the bounded child route for a supported lead, or undefined. */
function routeFor(parentModel, config) {
	if (!TEAMMATE_LEAD_MODELS.has(parentModel)) return undefined;
	return {
		provider: config.teammateProvider,
		model: parentModel === "mistral-5-nano"
			? (config.nanoTeammateModel || "mistral-5-nano-subagent")
			: config.teammateModel,
	};
}

/**
 * Decide how a startActivation spec must launch, deterministically.
 * Returns { action: "bind", binding } to inject the lead's ceiling entry,
 * { action: "pass" } to leave the spec untouched, or { action: "error", reason }
 * to reject the spawn. Only Muse Glimmer and Mistral 5 Nano leads may use
 * Agent Teams; their fresh teammates must use the matching 232K entry.
 * Unsupported team leads, unknown parent identities, and unbounded fork spawns
 * fail closed. Ordinary tool spawns retain their previous pass-through behavior.
 * The marked delegate_muse relay exception is limited to non-team tool calls.
 */
function decideLaunch(spec, config) {
	if (!config.enabled || !spec || typeof spec !== "object") return { action: "pass" };
	const request = spec.request;
	if (!request || typeof request !== "object") return { action: "pass" };
	const isTeamSpawn = spec.childId !== undefined;
	const parentModel = parentModelOf(request.parent);
	if (parentModel === undefined) {
		if (isTeamSpawn || spec.provider !== config.spawnProvider) {
			return {
				action: "error",
				reason: `Agent Teams require a detectable Muse Glimmer or Mistral 5 Nano lead; parent identity is unavailable`,
			};
		}
		return { action: "pass" };
	}
	const binding = routeFor(parentModel, config);
	// A fork keeps the lead's full route and is never a safe teammate.
	if (binding && spec.provider !== config.spawnProvider) {
		return {
			action: "error",
			reason: `fork spawns keep the parent route and cannot be bounded to ${binding.model}; use a fresh spawn`,
		};
	}
	const explicit = request.agentOptions;
	// delegate_muse retains its marked 300K relay exception only for non-team
	// tool calls. Teammates must always use their lead's 232K subagent route.
	if (!isTeamSpawn && request.delegateBatch === true && config.delegateModel
		&& explicit?.provider === config.delegateProvider && explicit?.model === config.delegateModel) {
		return { action: "pass" };
	}
	if (!binding) {
		if (!isTeamSpawn) return { action: "pass" };
		return {
			action: "error",
			reason: `Agent Teams require a Muse Glimmer or Mistral 5 Nano lead (got ${parentModel}); use a bound subagent instead`,
		};
	}
	if (explicit !== undefined) {
		if (explicit.provider === binding.provider && explicit.model === binding.model) {
			return { action: "pass" };
		}
		return {
			action: "error",
			reason: `launch is not bounded correctly: expected ${binding.provider}/${binding.model}, got ${explicit.provider ?? "?"}/${explicit.model ?? "?"}`,
		};
	}
	if (isTeamSpawn) return { action: "bind", binding };
	return {
		action: "error",
		reason: `Subagent spawns from ${parentModel} must bind provider: ${binding.provider}, model: ${binding.model} (forced 232K ceiling); omission inherits the full lead window`,
	};
}

/** Return a copy of the spec with the bounded teammate route injected. */
function bindTeammateSpec(spec, config, binding) {
	const route = binding ?? routeFor(parentModelOf(spec.request.parent), config);
	if (!route) throw new Error(`teammate-ceiling: no bounded teammate route for ${parentModelOf(spec.request.parent) ?? "unknown"}`);
	return {
		...spec,
		request: {
			...spec.request,
			agentOptions: { provider: route.provider, model: route.model },
		},
	};
}

function apply(ctx, config) {
	const subagents = ctx.subagents;
	if (!subagents || typeof subagents.startActivation !== "function") return;
	const originalMethod = subagents.startActivation;
	const original = originalMethod.bind(subagents);
	subagents.startActivation = async (spec) => {
		const decision = decideLaunch(spec, config);
		if (decision.action === "error") {
			throw new Error(`teammate-ceiling: ${decision.reason}`);
		}
		if (decision.action === "bind") {
			const binding = decision.binding;
			ctx.logger?.info?.(`teammate-ceiling: binding fresh teammate to ${binding.provider}/${binding.model} (232K forced ceiling)`);
			return original(bindTeammateSpec(spec, config, binding));
		}
		return original(spec);
	};
	ctx.effect(() => () => {
		subagents.startActivation = originalMethod;
	}, "teammate-ceiling.restoreStartActivation");
}

export { Config, apply, inject, name, decideLaunch, bindTeammateSpec, parentModelOf, routeFor, TEAMMATE_LEAD_MODELS };
