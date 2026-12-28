/**
 * @idris/dsh-parent-model — live parent-model marker.
 *
 * AGENTS.md is a static file: it cannot know which model a given session
 * runs on, and a hard-coded id there would go stale on the next model
 * switch. This plugin registers a system-prompt section at order 1 (right
 * after the deployment persona prefix, before every other section) whose
 * text is computed from the assembling agent's routed model
 * (session.requestHeader().config.model) on every assembly. The marker
 * names the model and points at the matching section of AGENTS.md, so the
 * model knows which per-model behavior rules apply from the first turn —
 * including after a mid-session switch, where the section re-renders with
 * the new route. Children (subagents, teammates) get their own marker for
 * their bound route.
 *
 * Section order is a raw finite number: getSectionOrder() only resolves
 * centrally-owned names, so order 1 is passed directly.
 */
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name. */
const name = "parent-model";
/** Services required by this plugin. */
const inject = ["systemPrompt"];
/** Loader schema. */
const Config = z.object({
	enabled: z.boolean().default(true),
	sectionName: z.string().default("parent-model"),
	/** Prompt order: 1 sits between DEPLOYMENT_PERSONA_PREFIX (0) and PLAN_POLICY (500). */
	order: z.number().default(1),
});

/** Known model ids -> display name + AGENTS.md section pointer. */
const KNOWN_MODELS = {
	"muse-glimmer": "Muse Glimmer 1.5 30B — use the 'Muse Glimmer 1.5 30B' section in AGENTS.md",
	"muse-glimmer-subagent": "Muse Glimmer 1.5 30B (sub-agent, 232K forced ceiling) — use the 'Muse Glimmer 1.5 30B' section in AGENTS.md",
	"qwen4-35b-a3b": "Qwen4 35B — use the 'qwen4-35b-a3b' section in AGENTS.md",
	"qwen4-35b-a3b-subagent": "Qwen4 35B (sub-agent, 147,456 ceiling) — use the 'qwen4-35b-a3b' section in AGENTS.md",
	"qwen3.8-flash-next": "Qwen3.8 Flash Next — use the 'qwen3.8-flash-next' section in AGENTS.md",
	"deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017 — use the 'deepseek-v4.1-flash-1017' section in AGENTS.md",
};

/** Resolve an agent's routed model id, or undefined when undetectable. */
/**
 * Resolve an agent's routed model id, or undefined when undetectable.
 * The latest request header owns the route after the first request;
 * creation options are the fallback before it (mirrors
 * parentAgentOptionsForDelegation in dsh-subagent).
 */
function agentModelOf(agent) {
	try {
		const config = agent?.session?.requestHeader?.()?.config;
		if (typeof config?.model === "string" && config.model.length > 0) return config.model;
		const created = agent?.options?.model;
		return typeof created === "string" && created.length > 0 ? created : void 0;
	} catch {
		return void 0;
	}
}

/** The marker text for one assembly, or "" when there is nothing to say. */
function parentModelText(context) {
	const model = agentModelOf(context?.agent);
	if (model === undefined) return "";
	const label = KNOWN_MODELS[model] ?? `${model} — see the matching section in AGENTS.md`;
	return `## Parent model (live): ${label}. Never assume the model from config or roster fields; this line is the live route.`;
}

function apply(ctx, config) {
	if (!config.enabled) return;
	const dispose = ctx.systemPrompt.section({
		name: config.sectionName,
		order: config.order,
		text: (context) => parentModelText(context),
	});
	ctx.effect(() => dispose, "parent-model.section");
}

export { Config, apply, inject, name, parentModelText, agentModelOf, KNOWN_MODELS };
