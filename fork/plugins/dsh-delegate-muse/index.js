/**
 * @idris/dsh-delegate-muse — forced local delegation on the Muse Glimmer route.
 *
 * Registers `delegate_muse`, a concurrent PARALLEL runner: every batch starts
 * self-contained subagent workers pinned to the local Muse Glimmer 1.5 30B
 * serve, and all workers decode simultaneously. Rebuilt 2026-12-23 after the
 * 2026-12-19 deletion, for a wall-clock A/B against delegate_35b
 * (llm-control\muse-vs-qwen4-wallclock-20261223): the hypothesis under test is
 * that with no main chat holding a 1M window, five Muse lanes at a 300,000
 * ceiling sharing the elastic KV pool beat five Qwen4 lanes at 147,456 on
 * end-to-end wall clock.
 *
 * Pool math (measured 2026-12-19, muse-glimmer-parallel-20261219): the Muse
 * int8 KV pool ceiling is 1,665,013 positions / 10.97 GiB. Five lanes at a
 * 300,000 ceiling = 1,500,000 positions worst case (165,013 headroom) and
 * ~10.35 GiB of int8 KV at full fill — inside the pool, unlike a 1M main chat
 * plus children. The ceiling is a worst-case bound: real lanes consume only
 * the tokens they actually hold, and the pool grows/shrinks elastically.
 *
 * Two modes, chosen by the CALLER's route (2026-12-23, eviction probe):
 *   - Muse lead (the main chat IS the resident model): CO-RESIDENT. No
 *     window rewrite, no card restart. Workers launch on `subagentModel`
 *     (300,000 cordis ceiling, compaction at 255,000) against the daily
 *     engine; when five 300K lanes overflow the 1,665,013-position pool the
 *     engine parks the idle main chat in the RAM conversation cache and
 *     restores it in ~3 s when it returns (measured: main 888,152 tokens +
 *     5x299K, demand 718K over ceiling, zero aborts). Requires the daily
 *     config to carry max-running >= 5 and conversation-cache-slots >= 6.
 *   - Any other lead: RELAY. The live backend unloads and reloads in
 *     sub-agent mode (max-context down to subagentContextWindow, max-running
 *     up to 5 lanes), the batch runs, then the original config is restored
 *     byte-exact and the CALLER's model restarts (mistral/qwen4/deepseek),
 *     not muse. The card STOP takes the whole stack down, as before.
 *
 * Window verification (Basalt 0.11.0): unlike the Qwen4 `kv slot cuda0` load
 * line, the museglimmer engine logs `... context <window> x <n> sessions,
 * int8 KV` in the engine log. verifyEngineContextLine parses THAT line and
 * fails closed when the newest load does not serve the requested window.
 *
 * Route ownership: this plugin enforces ONLY the `muse-glimmer` route. The
 * co-resident path (native `subagent` children bound to
 * local/muse-glimmer-subagent at 232,000, no relay) is untouched except that
 * its occupants count toward this plugin's cap when they are actively running.
 * Never run delegate_muse and delegate_35b in the same window — one resident
 * model at a time.
 */
import { readFileSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

const TOOLS = path.join(os.homedir(), "llm-control");

/** Cordis plugin name. */
const name = "delegate-muse";
/** Services required by this plugin. */
const inject = ["agents", "subagents", "tools", "systemPrompt"];
/** Loader schema. */
const Config = z.object({
	provider: z.string().default("local"),
	model: z.string().default("muse-glimmer"),
	childProvider: z.string().default("spawn"),
	maxWorkers: z.number().step(1).min(1).max(8).default(5),
	// Pool-derived cap check (hardwareSlotCeiling): 5 lanes x 300,000 positions
	// at ~7,200 B/token (int8 KV 6.9 KiB + margin) = 10.8 GB worst case,
	// inside the measured 1,665,013-position / 10.97 GiB pool ceiling.
	hostKvCapacityBytes: z.number().step(1).min(1).default(10800000000),
	fullContextKvBytes: z.number().step(1).min(1).default(2160000000),
	// Sub-agent mode relay (non-Muse leads only): switch the serve to
	// sub-agent mode (300,000 ceiling, 5 lanes), restart, verify the RUNNING
	// engine serves the new window, run the workers concurrently, then
	// restore the original config and restart the caller's model. Muse
	// leads run co-resident instead (no relay; see verifyCoResidentConfig).
	subagentContextWindow: z.number().step(1).min(1).default(300000),
	subagentMaxRunning: z.number().step(1).min(1).max(64).default(5),
	// The model id workers are LAUNCHED on. The relay sizes the ENGINE at
	// subagentContextWindow per batch; this id's cordis.patch.yml entry sizes
	// DSH at the same window, so compaction fires inside it instead of worker
	// history growing into the engine's fit-max-tokens clamp. The gateway
	// prices the id at subagentContextWindow and normalizes it back to `model`.
	subagentModel: z.string().default("muse-glimmer-delegate"),
	serveConfigPath: z.string().default(path.join(TOOLS, "basalt-muse.json")),
	subagentRelay: z.boolean().default(true),
	receiptPath: z.string().default(path.join(TOOLS, "muse-delegate-relay-receipt.json"))
});
/** Tools that consume a cache slot on the Muse route and therefore obey its cap. */
const DELEGATION_TOOLS = new Set(["delegate_muse", "subagent", "subagent_fork", "spawn_teammate", "workflow"]);
/**
 * Slot accounting: a slot is occupied only by a conversation the serve is
 * ACTUALLY RUNNING right now — an Agent whose status is "running". Idle
 * chats, parked workers, and closed chats take NO slot. The calling chat is
 * never charged — while its batch runs, its own parked history is the
 * eviction target by design. This plugin charges ONLY the muse-glimmer route.
 */
/** Conversations actively occupying the serve: every non-idle Agent on the route except the caller. */
function activeRouteOccupants(ctx, route, caller, aliases) {
	let live = 0;
	for (const agent of ctx.agents.list()) {
		if (agent === caller) continue;
		if (agent.status !== "running") continue;
		if (normalizeRoute(routeOf(agent), aliases) !== route) continue;
		live += 1;
	}
	return live;
}
/** Live route of an agent: the model its requests actually run on. */
function routeOf(agent) {
	const live = agent?.session?.requestHeader()?.config;
	return live?.model ?? agent?.options?.model ?? "unknown";
}
/** A worker's sub-agent id charges to its parent route. */
function normalizeRoute(model, aliases) {
	return aliases?.[model] ?? model;
}
/** Worst-case full-context worker capacity from the Muse serve's measured pool budget. */
function hardwareSlotCeiling(cfg) {
	return Math.max(1, Math.floor(cfg.hostKvCapacityBytes / cfg.fullContextKvBytes));
}
/** Effective worker cap for every call. */
function budgetFor(cfg) {
	return Math.min(cfg.maxWorkers, hardwareSlotCeiling(cfg));
}
/**
 * Rewrite every "max-context": N (and, when given, every "max-running": M) in
 * the serve config; returns the original text for restore. Throws when a key
 * is absent so the relay never runs on a config it cannot fully rewrite.
 */
function setServeMode(path_, contextWindow, maxRunning) {
	const raw = readFileSync(path_, "utf8");
	let next = raw.replace(/("max-context"\s*:\s*)\d+/g, (_, prefix) => `${prefix}${contextWindow}`);
	if (next === raw) throw new Error(`setServeMode: no "max-context" keys found in ${path_}`);
	if (maxRunning !== undefined && maxRunning !== null) {
		const withRunning = next.replace(/("max-running"\s*:\s*)\d+/g, (_, prefix) => `${prefix}${maxRunning}`);
		if (withRunning === next) throw new Error(`setServeMode: no "max-running" key found in ${path_}`);
		next = withRunning;
	}
	writeFileSync(path_, next, "utf8");
	return raw;
}
/** Back-compat context-only switch (exported; older callers and tests use it). */
function setServeWindow(path_, tokens) {
	return setServeMode(path_, tokens, undefined);
}
/** Phone-control card start key that reloads a route's daily backend. */
const CARD_MODEL_BY_ROUTE = {
	"muse-glimmer": "muse",
	"mistral-5-nano": "mistral",
	"qwen4-35b-a3b": "qwen4",
	"deepseek-v4.1-flash-1214": "deepseek",
};
/** Card start key for the caller's route after a relay batch (fallback: muse). */
function restoreStartModel(route) {
	return CARD_MODEL_BY_ROUTE[route] ?? "muse";
}
/**
 * Co-resident batches run against the DAILY engine, so it must already be
 * shaped for main + lanes: max-running >= lanes and one conversation-cache
 * slot per lane PLUS the parked main chat. Fail closed with the exact bump
 * needed rather than letting the 5th lane queue behind max-running.
 */
function verifyCoResidentConfig(path_, cfg) {
	const raw = readFileSync(path_, "utf8");
	const running = [...raw.matchAll(/"max-running"\s*:\s*(\d+)/g)].map((m) => +m[1]);
	const slots = [...raw.matchAll(/"conversation-cache-slots"\s*:\s*(\d+)/g)].map((m) => +m[1]);
	const maxRunning = running.length ? Math.max(...running) : 0;
	const cacheSlots = slots.length ? Math.max(...slots) : 0;
	if (maxRunning < cfg.subagentMaxRunning || cacheSlots < cfg.subagentMaxRunning + 1) {
		throw new Error(
			`delegate_muse: co-resident batch from a Muse main needs the daily ${path_} to carry ` +
			`max-running >= ${cfg.subagentMaxRunning} and conversation-cache-slots >= ${cfg.subagentMaxRunning + 1} ` +
			`(probe-verified shape: main + 5 lanes, engine parks the main chat in RAM); ` +
			`got max-running ${maxRunning}, conversation-cache-slots ${cacheSlots}. ` +
			`Bump the daily config once and card-restart muse, then retry.`);
	}
}
/** Phone-control card API — the sanctioned stop/start path. */
const CARD = "http://127.0.0.1:4098";

async function cardJson(path, init) {
	const res = await fetch(CARD + path, init);
	if (!res.ok) throw new Error(`card ${path}: HTTP ${res.status}`);
	return res.json();
}

async function getCsrf(timeoutMs = 300000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const s = await cardJson("/api/status");
			if (s.csrf) return s.csrf;
		} catch { /* card not up yet */ }
		await new Promise((r) => setTimeout(r, 10000));
	}
	return "";
}

async function cardAction(csrf, action, confirm, model = "muse", extra = null) {
	const body = { action, model, request_id: crypto.randomUUID() };
	if (confirm) body.confirmation = confirm;
	// relay:true — the schedule sentinel must not refuse the relay's own restart.
	if (extra) Object.assign(body, extra);
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			return await cardJson("/api/action", {
				method: "POST", body: JSON.stringify(body),
				headers: { "Content-Type": "application/json", "X-Control-Token": csrf, Origin: CARD }
			});
		} catch (e) {
			const msg = String((e && e.message) || e);
			await new Promise((r) => setTimeout(r, /409|400|403/.test(msg) ? 30000 : 15000));
		}
	}
	throw new Error(`card action ${action} never accepted`);
}

async function waitCardJob(csrf, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 15000));
		try {
			const s = await cardJson("/api/status");
			if (s.job && s.job.state && s.job.state !== "running") return s.job.state;
		} catch { /* keep polling */ }
	}
	return "timeout";
}

/**
 * Backend restart via the sanctioned card path: card STOP MODELS kills the
 * backend tree, delegated to phone-control's OWN process context. The card's
 * stop takes the ENTIRE model stack down — router (:8000), llama-swap (:8001)
 * and every backend — so a restart is a STOP followed by a START: the start
 * revives llama-swap and preloads the requested model from the config on
 * disk at that moment. The switch path preloads muse from the rewritten
 * sub-agent config; the restore path preloads the daily config.
 */
async function restartBackend(cfg, startModel = "muse") {
	const h = cfg.cardHelpers ?? { getCsrf, cardAction, waitCardJob };
	const csrf = await h.getCsrf();
	if (!csrf) throw new Error("restartBackend: phone-control never came back");
	await h.cardAction(csrf, "stop", "STOP MODELS");
	await h.waitCardJob(csrf, 900000);
	// relay:true — the schedule sentinel must not refuse the relay's own restart.
	await h.cardAction(csrf, "start", "", startModel, { relay: true });
	await h.waitCardJob(csrf, 900000);
}

/** Parse one engine-log text for the newest museglimmer `context N x M sessions` load line. */
function latestContextWindowFromLog(text) {
	const tsRe = /^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\s/;
	const ctxRe = /context (\d+) x (\d+) sessions/;
	let best = null;
	const now = Date.now();
	const year = new Date().getFullYear();
	for (const line of text.split("\n")) {
		const m = ctxRe.exec(line);
		if (!m) continue;
		const t = tsRe.exec(line);
		if (!t) continue;
		const ts = new Date(year, +t[1] - 1, +t[2], +t[3], +t[4], +t[5]).getTime();
		if (ts > now + 120000) continue;
		if (!best || ts > best.ts) best = { ts, window: +m[1], sessions: +m[2] };
	}
	return best;
}
/**
 * Verify the RUNNING engine actually serves the requested window: the newest
 * timestamped `context N x M sessions` line across museglimmer engine logs
 * must carry it. Fails closed when the restart did not take effect.
 */
async function verifyEngineContextLine(expectedWindow) {
	const cacheRoot = path.join(os.homedir(), ".cache", "basalt");
	let dirs;
	try { dirs = await fsp.readdir(cacheRoot); } catch { throw new Error("verifyEngineContextLine: Basalt cache root unreadable"); }
	let best = null;
	for (const dir of dirs) {
		let text;
		try { text = await fsp.readFile(path.join(cacheRoot, dir, "engine.log"), "utf8"); } catch { continue; }
		if (!text.includes("museglimmer")) continue;
		const found = latestContextWindowFromLog(text);
		if (found && (!best || found.ts > best.ts)) best = found;
	}
	if (!best) throw new Error("verifyEngineContextLine: no timestamped context line in any museglimmer engine log");
	if (best.window !== expectedWindow) {
		throw new Error(`newest museglimmer engine load serves window ${best.window}, expected ${expectedWindow} — the backend restart did not take effect`);
	}
	return best;
}
/** Gate on a real completion, never on /v1/models (the pack lazily loads). */
async function warmGate(cfg, timeoutMs = 300000) {
	const body = JSON.stringify({ model: cfg.model, messages: [{ role: "user", content: "Say ok." }], max_tokens: 8, temperature: 0 });
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch("http://127.0.0.1:8001/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body });
			if (res.ok) return true;
		} catch { /* backend still down */ }
		await new Promise((resolve) => setTimeout(resolve, 6000));
	}
	return false;
}
/** Canonical output record promised to the model by delegate_muse. */
const BATCH_VALUE_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		kind: { type: "string", required: true, const: "activation-batch" },
		model: { type: "string", required: true },
		workers: { type: "integer", required: true },
		subagentIds: { type: "array", required: true, items: { type: "string" } },
		results: {
			type: "array", required: true,
			items: {
				type: "object", additionalProperties: false,
				properties: {
					label: { type: "string", required: true },
					subagentId: { type: "string", required: true },
					stopReason: { type: "string", required: true },
					output: { type: "string", required: true },
					reportTruncated: { type: "boolean", required: true },
					diagnostic: { type: "string" }
				}
			}
		},
		note: { type: "string", required: true }
	}
};
/** Cap each worker report so one batch cannot flood the caller's context. */
const MAX_REPORT_CHARS = 24000;
/** Extract the child's closing text blocks from its terminal output. */
function outputText(output) {
	const text = [];
	for (const block of output ?? []) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) text.push(block.text);
	}
	return text.join("\n");
}
/** Project one settled activation into the model-facing batch report. */
function reportOf(entry, result) {
	const text = outputText(result.output);
	const truncated = text.length > MAX_REPORT_CHARS;
	const report = {
		label: entry.label,
		subagentId: entry.activation.childId,
		stopReason: result.stopReason,
		output: truncated ? text.slice(0, MAX_REPORT_CHARS) : text,
		reportTruncated: truncated
	};
	if (result.diagnostic !== void 0) report.diagnostic = result.diagnostic;
	return report;
}
/** Project one activation infrastructure failure into the same report shape. */
function failedReport(entry, error) {
	return {
		label: entry.label,
		subagentId: entry.activation.childId,
		stopReason: "error",
		output: "",
		reportTruncated: false,
		diagnostic: `worker activation failed: ${String(error).slice(0, 4096)}`
	};
}
/** Render the settled batch as readable per-worker sections, not escaped JSON. */
function renderBatch(value) {
	const lines = [`delegate_muse: ${value.workers} worker(s) on ${value.model} settled.`];
	for (const report of value.results ?? []) {
		lines.push("", `## ${report.label} (${report.subagentId}) — ${report.stopReason}`);
		lines.push(report.output.length > 0 ? report.output : "(no closing text)");
		if (report.reportTruncated) lines.push(`[report truncated to ${MAX_REPORT_CHARS} characters; the full text remains in the child session]`);
		if (report.diagnostic !== void 0) lines.push(`diagnostic: ${report.diagnostic}`);
	}
	lines.push("", value.note);
	return [{ type: "text", text: lines.join("\n") }];
}
/** Declare the batch output schema with a readable model-facing renderer. */
function batchOutput(schema) {
	return { schema, render: (_args, value) => renderBatch(value) };
}
/** Model-facing wording for the forced delegation path. */
function policyText(cfg) {
	const cap = budgetFor(cfg);
	return `Delegation on this machine (enforced): Muse Glimmer delegated workers run on the local ${cfg.model} serve through delegate_muse({ prompts: [...], labels: [...] }). delegate_muse is a concurrent PARALLEL runner: all workers decode simultaneously — up to ${cap} at once. Two modes, chosen by YOUR route: if your main chat runs on Muse Glimmer, the batch is CO-RESIDENT — no restart, no window rewrite; the engine parks your idle main chat in the RAM conversation cache and restores it when it returns (probe-verified 2026-12-23: main 888K + 5x300K, demand 718K over the pool ceiling, main restored in 3.1 s). From any other lead (Mistral, Qwen4, DeepSeek) the batch RELAYS: the live backend unloads and reloads in sub-agent mode (worst-case ceiling max-context ${cfg.subagentContextWindow} — workers launch on ${cfg.subagentModel}, whose DSH config carries the same window, so they compact before hitting it at 255,000 — and ${cfg.subagentMaxRunning} parallel lanes), verifies the running engine serves that window from its engine log, runs the batch, then restores the live config byte-exact and restarts the CALLER's model. Pool math: ${cap} lanes x ${cfg.subagentContextWindow} = 1,500,000 positions worst case, inside the measured 1,665,013-position / 10.97 GiB int8 KV pool ceiling (relay batches only — co-resident batches share the pool with a parked main chat). Only conversations actually running on the serve consume a slot: your own chat, other open chats at rest, and finished workers take none. The calling chat is evicted during the batch (its parked history is the eviction target by design) and cold-reloads afterwards (relay batches; co-resident mains stay warm in RAM); the relay card-stops the WHOLE stack for the batch window — do NOT message other sessions on ANY route mid-batch (other routes cannot cold-load alongside the sub-agent engine — VRAM conflict). Never run delegate_muse and delegate_35b in the same window (one resident model). A call past the cap is refused — queue the extra work and retry when a worker settles. delegate_muse keeps its tool call open until every worker settles and returns all reports in one result; do not cancel it or interleave your own model requests while it runs. Prefer delegate_muse only for batches where the 300,000 ceiling or the 5-lane pool matters; co-resident bound subagents (local/muse-glimmer-subagent, 232,000) remain the default for Muse main chats that keep working. Worker read discipline (enforced by compaction geometry): when a worker reads a file sequentially in chunks, it must issue ONE read call per turn. Parallel read batches defeat compaction retention granularity — compaction must never split a tool-call/result group, so the retained tail is always a whole batch (~32K) and the post-compaction prompt stays ~55K instead of the 13,361-token retainTokens budget (retainRatio 0.05 for muse-glimmer-delegate). Serial reads make the post-compaction target land at the main model's relative level (~12% of window).`;
}
/** Register the tool and prompt block inside one Agent scope. */
function install(agent, ctx, cfg) {
	const scoped = agent.ctx;
	const activeBatches = new Set();
	const disposers = [];
	const register = (disposer) => { disposers.push(disposer); };
	try {
		try {
			register(scoped.systemPrompt.section({
				name: "delegate-muse:policy",
				order: scoped.systemPrompt.getSectionOrder("TEAM_POLICY") + 3,
				text: policyText(cfg)
			}));
		} catch {
			/* A section order for an unknown key must never block the tool itself. */
		}
		register(scoped.tools.register(defineTool({
			name: "delegate_muse",
			description: `Start one batch of self-contained subagent workers, each pinned to the local ${cfg.model} serve on ${cfg.subagentModel} (the client-side twin of the engine's sub-agent window), running as a concurrent parallel batch — true parallel decode, up to ${budgetFor(cfg)} at once. From a Muse main chat the batch runs co-resident (no restart; the engine parks the main chat in RAM). From any other lead it unloads/reloads the muse backend in sub-agent mode (a ${cfg.subagentContextWindow}-token worst-case ceiling context window with ${cfg.subagentMaxRunning} parallel lanes), verifies the running engine serves that window, and restores the caller's model afterwards. Queue work past the cap. Ordinary chats do not consume these worker slots. This call stays open until every worker settles and returns all reports in one result; do not cancel it mid-batch.`,
			parameters: {
				prompts: {
					type: "array", required: true, items: { type: "string" },
					description: "One complete, self-contained task per entry. Include every path and expected output; workers share no context."
				},
				labels: {
					type: "array", items: { type: "string" },
					description: "Optional short label per task, same order as prompts."
				},
				cwd: { type: "string", description: "Optional initial working directory for the workers." }
			},
			output: batchOutput(BATCH_VALUE_SCHEMA),
			isConcurrencySafe: () => true,
			async execute(args, exec) {
				const parent = exec.agent;
				/* v8 ignore next 1 */
				if (!parent) throw new Error("delegate_muse requires a calling Agent");
				if (activeBatches.has(parent)) throw new Error("delegate_muse: this chat already has a running batch; wait for it to settle before starting another");
				const prompts = Array.isArray(args.prompts) ? args.prompts : [];
				if (prompts.length === 0) throw new Error("delegate_muse needs at least one prompt");
				const route = cfg.model;
				const routeAliases = { [cfg.subagentModel]: cfg.model, "muse-glimmer-subagent": cfg.model };
				const budget = budgetFor(cfg);
				const live = activeRouteOccupants(ctx, route, parent, routeAliases);
				const room = budget - live;
				if (prompts.length > room) throw new Error(`delegate_muse: ${prompts.length} tasks exceed the ${room} free ${route} worker slot(s) of ${budget}; ${live} conversation(s) are actually running on that serve right now — idle chats and parked workers take no slot; launch what fits and queue the rest`);
				const provider = ctx.subagents.getProvider(cfg.childProvider);
				/* v8 ignore next 1 */
				if (!provider) throw new Error(`subagent provider "${cfg.childProvider}" is not registered`);
				/* Sub-agent mode relay: switch the serve to sub-agent mode (ceiling
				   context window + parallel lanes), restart, WARM-GATE, and verify
				   the RUNNING engine serves the new window before any worker starts.
				   Inside the try so every failure path reaches the finally restore. */
				const callerRoute = normalizeRoute(routeOf(parent), routeAliases);
				const coResident = callerRoute === route;
				const restoreModel = restoreStartModel(callerRoute);
				let serveOriginal = null;
				let relayRestored = false;
				if (cfg.subagentRelay && !coResident) {
					try {
						serveOriginal = cfg.setServeMode(cfg.serveConfigPath, cfg.subagentContextWindow, cfg.subagentMaxRunning);
						await cfg.restartBackend(cfg, "muse");
						if (!(await cfg.warmGate(cfg))) {
							writeFileSync(cfg.serveConfigPath, serveOriginal, "utf8");
							relayRestored = true;
							await cfg.restartBackend(cfg, restoreModel);
							const recovered = await cfg.warmGate(cfg, 120000);
							try {
								writeFileSync(cfg.receiptPath, JSON.stringify({ ts: new Date().toISOString(), restored: recovered, warmFailure: true, contextWindow: cfg.subagentContextWindow, maxRunning: cfg.subagentMaxRunning, workers: 0 }, null, 2), "utf8");
							} catch { /* receipt write failed */ }
							throw new Error(`delegate_muse: sub-agent relay could not warm the backend at ${cfg.subagentContextWindow}/${cfg.subagentMaxRunning}; serve config restored`);
						}
						try {
							await cfg.verifyEngineWindow(cfg.subagentContextWindow);
						} catch (verifyError) {
							/* The restart did not take: fail closed, restore, record. */
							writeFileSync(cfg.serveConfigPath, serveOriginal, "utf8");
							relayRestored = true;
							await cfg.restartBackend(cfg, restoreModel);
							const recovered = await cfg.warmGate(cfg, 120000);
							try {
								writeFileSync(cfg.receiptPath, JSON.stringify({ ts: new Date().toISOString(), restored: recovered, verifyFailure: true, contextWindow: cfg.subagentContextWindow, maxRunning: cfg.subagentMaxRunning, workers: 0 }, null, 2), "utf8");
							} catch { /* receipt write failed */ }
							throw new Error(`delegate_muse: sub-agent relay could not verify the engine window at ${cfg.subagentContextWindow}: ${verifyError.message}; serve config restored`);
						}
					} catch (relayError) {
						/* A failure BEFORE the worker loop (e.g. restartBackend could not
						   reach phone-control) must still restore the config. */
						if (serveOriginal !== null && !relayRestored) {
							try { writeFileSync(cfg.serveConfigPath, serveOriginal, "utf8"); } catch { /* restore failed */ }
							try {
								writeFileSync(cfg.receiptPath, JSON.stringify({ ts: new Date().toISOString(), restored: true, restartFailure: true, contextWindow: cfg.subagentContextWindow, maxRunning: cfg.subagentMaxRunning, workers: 0 }, null, 2), "utf8");
							} catch { /* receipt write failed */ }
						}
						throw relayError;
					}
				} else if (coResident) {
					/* Muse lead: daily engine, no relay. The daily config must
					   already hold main + lanes (max-running / cache slots);
					   fail closed before any worker starts otherwise. */
					verifyCoResidentConfig(cfg.serveConfigPath, cfg);
				}
				const entries = [];
				const onAbort = () => {
					for (const entry of entries) void entry.activation.dispose().catch(() => void 0);
				};
				activeBatches.add(parent);
				exec.signal.addEventListener("abort", onAbort, { once: true });
				try {
					for (let i = 0; i < prompts.length; i += 1) {
						if (exec.signal.aborted) throw new Error("delegate_muse was cancelled before every worker started");
						const label = args.labels?.[i] ?? `muse-worker-${i + 1}`;
						const activation = await ctx.subagents.startActivation({
							provider: cfg.childProvider,
							label,
							request: {
								...args.cwd === void 0 ? {} : { cwd: args.cwd },
								prompt: [{ type: "text", text: prompts[i] }],
								parent,
								agentOptions: { provider: cfg.provider, model: cfg.subagentModel },
								// teammate-ceiling hook: relay batches only may launch
								// on the 300,000 delegate entry; ad-hoc spawns naming
								// it without this marker are rejected.
								delegateBatch: true
							},
							signal: exec.signal,
							delivery: "caller"
						});
						entries.push({ activation, label });
					}
					const settled = await Promise.allSettled(entries.map((entry) => entry.activation.result));
					const results = settled.map((outcome, index) => outcome.status === "fulfilled" ? reportOf(entries[index], outcome.value) : failedReport(entries[index], outcome.reason));
					return {
						kind: "activation-batch",
						model: `${cfg.provider}/${cfg.model}`,
						workers: entries.length,
						subagentIds: entries.map((entry) => entry.activation.childId),
						results,
						note: "All workers settled; this batch is complete. Reports are each worker's final assistant text, capped at 24,000 characters."
					};
				} catch (error) {
					await Promise.allSettled(entries.map((entry) => entry.activation.dispose()));
					throw error;
				} finally {
					if (serveOriginal !== null) {
						/* Restore the serve config even on failure; best-effort restart. */
						try { writeFileSync(cfg.serveConfigPath, serveOriginal, "utf8"); } catch { /* config restore failed - receipt below records it */ }
						await cfg.restartBackend(cfg, restoreModel);
						const ok = await cfg.warmGate(cfg, 120000);
						let windowVerified = null;
						try {
							const wm = /"max-context"\s*:\s*(\d+)/.exec(serveOriginal);
							if (wm) { await cfg.verifyEngineWindow(+wm[1]); windowVerified = true; }
						} catch { windowVerified = false; }
						try {
							writeFileSync(cfg.receiptPath, JSON.stringify({ ts: new Date().toISOString(), restored: ok, windowVerified, contextWindow: cfg.subagentContextWindow, maxRunning: cfg.subagentMaxRunning, workers: entries.length }, null, 2), "utf8");
						} catch { /* receipt write failed */ }
					}
					exec.signal.removeEventListener("abort", onAbort);
					activeBatches.delete(parent);
				}
			}
		})));
	} catch (error) {
		for (const dispose of disposers.reverse()) dispose();
		throw error;
	}
	return () => {
		for (const dispose of disposers.reverse()) dispose();
	};
}
/** Install for every Agent, and enforce the cap on the Muse route globally. */
function apply(ctx, config = {}) {
	const cfg = {
		provider: config.provider ?? "local",
		model: config.model ?? "muse-glimmer",
		childProvider: config.childProvider ?? "spawn",
		maxWorkers: config.maxWorkers ?? 5,
		hostKvCapacityBytes: config.hostKvCapacityBytes ?? 10800000000,
		fullContextKvBytes: config.fullContextKvBytes ?? 2160000000,
		subagentContextWindow: config.subagentContextWindow ?? 300000,
		subagentMaxRunning: config.subagentMaxRunning ?? 5,
		subagentModel: config.subagentModel ?? "muse-glimmer-delegate",
		serveConfigPath: config.serveConfigPath ?? path.join(TOOLS, "basalt-muse.json"),
		subagentRelay: config.subagentRelay ?? true,
		receiptPath: config.receiptPath ?? path.join(TOOLS, "muse-delegate-relay-receipt.json"),
		setServeMode: config.setServeMode ?? setServeMode,
		restartBackend: config.restartBackend ?? restartBackend,
		cardHelpers: config.cardHelpers ?? { getCsrf, cardAction, waitCardJob },
		verifyEngineWindow: config.verifyEngineContextLine ?? verifyEngineContextLine,
		warmGate: config.warmGate ?? warmGate
	};
	const installed = new Map();
	const maybeInstall = (agent) => {
		if (installed.has(agent)) return;
		installed.set(agent, install(agent, ctx, cfg));
	};
	for (const agent of ctx.agents.list()) maybeInstall(agent);
	ctx.on("agent/created", ({ agent }) => {
		maybeInstall(agent);
	});
	ctx.on("agent/disposed", ({ agent }) => {
		installed.get(agent)?.();
		installed.delete(agent);
	});
	ctx.tools.guard((execution) => {
		const tool = execution?.toolName ?? execution?.name;
		if (typeof tool !== "string" || !DELEGATION_TOOLS.has(tool)) return void 0;
		// This plugin owns ONLY the Muse route: delegate_muse always lands
		// there, and every other delegation is charged here only when the
		// calling agent's own route IS Muse. Other routes fall through
		// untouched. A worker's sub-agent id normalizes to the parent route
		// so worker conversations count toward the same cap.
		const routeAliases = { [cfg.subagentModel]: cfg.model, "muse-glimmer-subagent": cfg.model };
		const route = tool === "delegate_muse" ? cfg.model : normalizeRoute(routeOf(execution?.agent), routeAliases);
		if (route !== cfg.model) return void 0;
		const budget = budgetFor(cfg);
		// Only conversations actually running on the serve are charged. Idle
		// chats, parked workers, and the caller are eviction fodder by design.
		const live = activeRouteOccupants(ctx, route, execution?.agent, routeAliases);
		if (live >= budget) return `cache cap reached on ${route}: ${live}/${budget} conversations are actively running on that serve; wait for one to settle, or use delegate_muse for the cached Muse pool`;
		return void 0;
	});
	ctx.effect(() => () => {
		for (const dispose of installed.values()) dispose();
		installed.clear();
	}, "delegate-muse.scopedTools()");
}
export { Config, apply, inject, name, setServeWindow, setServeMode, restartBackend, verifyEngineContextLine, latestContextWindowFromLog, restoreStartModel, verifyCoResidentConfig };
