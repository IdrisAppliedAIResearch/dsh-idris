// @idris/dsh-research-tools
//
// Machine-local DSH plugin — a port of the OpenCode "research-tools" plugin
// (~\.config\opencode\plugins\research-tools.js) onto DSH's
// native primitives:
//
//   OpenCode concept                     DSH primitive used here
//   ──────────────────────────────────────────────────────────────
//   tool(...) registrations             ctx.tools.register(defineTool(...))
//   experimental.chat.system.transform  `systemPrompt` context contribution
//                                       (guidance.txt, re-read lazily so edits
//                                       apply without a restart)
//   tool.execute.before guard           `tools/pre-execute` waterfall gate
//                                       (only when blockWebTools is true)
//   shared research broker              the same core module, imported by the
//                                       DSH process (per-process Symbol.for
//                                       broker, like the OpenCode service)
//
// The five tools wrap the shared engine in llm-control\research\core.mjs
// (three search sources one after the other, shared queue/cache/access-block memory,
// Workday handling).
// All tool results return the engine's JSON result object (status, source,
// evidence, exact access/error category) as a string, mirroring OpenCode.
//
// config.blockWebTools (default false): when true, the pre-execute gate
// refuses DSH's built-in web_search/web_fetch with OpenCode's redirect
// errors, so every web call goes through the shared broker. When false
// (the chosen default) the built-ins stay available as a plain-HTTP
// fallback and the guidance text says so — the OpenCode hard block existed
// to protect the shared Exa credits from uncoordinated/legacy
// calls, a problem that does not exist for DSH's built-in tools.
//
// Mounted by a profile's (or the home) cordis.patch.yml entry:
//   - id: research-tools
//     name: "@idris/dsh-research-tools"
//     config:
//       blockWebTools: false

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

const RESEARCH = join(homedir(), "llm-control", "research");
const DEFAULT_CORE = pathToFileURL(join(RESEARCH, "core.mjs")).href;
const DEFAULT_GUIDANCE = join(RESEARCH, "guidance.txt");

const Config = z.object({
	/** URL/path of the research core module exporting `shared`. */
	core: z.string().default(DEFAULT_CORE),
	/** Path of the model-facing research guidance text. */
	guidance: z.string().default(DEFAULT_GUIDANCE),
	/** true: refuse built-in web_search/web_fetch (OpenCode behavior); false: keep them as a fallback. */
	blockWebTools: z.boolean().default(false)
});

const name = "research-tools";
const inject = ["tools", "systemPrompt"];

// The OpenCode guard's exact redirect messages (tool.execute.before port).
const WEB_REDIRECTS = {
	web_search: "Use research_search instead. It uses the configured provider, shared queue and cache.",
	web_fetch: "Use research_fetch for known URLs, career_jobs for Workday, or research_browser for JavaScript pages. These return explicit evidence/access status."
};

// Tool descriptions are ported verbatim from the OpenCode plugin.
const TOOLS = [
	{
		id: "research_search",
		description: "Search the web. Asks Keenable, then Mwmbl, then Exa: the first one with results answers. Queue and cache are shared across workers. Never put anything private into a query (names, addresses, e-mail, keys, file paths, project names): the sources store it. Results are leads and can be stale, so open the page before you quote it. Nothing is ever bought.",
		parameters: {
			query: { type: "string", required: true, description: "The search query." },
			// Optional parameters omit `required` (the DSH schema compiler only
			// accepts `required: true` when the key is present); the DSH value
			// schema DSL has no minimum/maximum, so bounds live in the
			// description and the engine enforces them.
			numResults: { type: "integer", description: "Number of results, 1-10." }
		},
		call: (shared, args, exec) => shared.search(args, exec.signal)
	},
	{
		id: "research_fetch",
		description: "Read a known public URL directly, without AI paraphrasing. Returns text, links, JSON-LD job postings, timestamp and exact access/error category. Obeys robots and shares access-block/cooldown memory.",
		parameters: {
			url: { type: "string", required: true, description: "The public URL to read." }
		},
		call: (shared, args, exec) => shared.page(args.url, exec.signal)
	},
	{
		id: "research_browser",
		description: "Read a JavaScript-rendered public page in an invisible on-demand browser. Starts and closes its own browser for each request; no external debug port needed. Use for JS shells, not to bypass 401/403/robots/challenges. Returns rendered text and links; cannot log in, click Apply or submit forms.",
		parameters: {
			url: { type: "string", required: true, description: "The public URL to render." }
		},
		call: (shared, args, exec) => shared.browser(args.url, exec.signal)
	},
	{
		id: "career_jobs",
		description: "Read an actual employer-linked Workday board or posting URL. Board: optional query/offset; detail: exact posting URL. Uses correct tenant, POST pagination, jobDescription and canApply. Other sites return direct HTML/JSON evidence and links for portal discovery. Never guess board tokens or location slugs.",
		parameters: {
			url: { type: "string", required: true, description: "The Workday (or other) board/posting URL." },
			query: { type: "string", description: "Board search query (boards only)." },
			offset: { type: "integer", description: "Board pagination offset, 0-1000." }
		},
		call: (shared, args, exec) => shared.career(args, exec.signal)
	},
	{
		id: "research_status",
		description: "Check research credential readiness, shared cooldown, cache and request counters. Never returns secrets.",
		parameters: {},
		call: (shared) => shared.status()
	}
];

function apply(ctx, config = {}) {
	const coreUrl = config.core ?? DEFAULT_CORE;
	const guidancePath = config.guidance ?? DEFAULT_GUIDANCE;
	const blockWebTools = config.blockWebTools ?? false;

	// Lazy, cached import of the shared broker. The engine's own deps
	// (linkedom, playwright-core, robots-parser) resolve from its own
	// node_modules next to core.mjs.
	let sharedPromise;
	function getShared() {
		if (!sharedPromise) {
			sharedPromise = import(coreUrl).then((m) => {
				if (!m?.shared) throw new Error("research core module did not export 'shared'");
				return m.shared;
			});
		}
		return sharedPromise;
	}

	// The model-facing guidance (the OpenCode system-transform port).
	// Re-read lazily so edits to the guidance file apply without a restart,
	// matching OpenCode's per-turn transform behavior.
	ctx.inject(["systemPrompt"], (scope) => {
		scope.systemPrompt.context({
			name: "research:policy",
			order: 117,
			text: () => guidanceText(blockWebTools)
		});
	});

	// DSH context text providers are evaluated synchronously at every
	// assembly; an async provider would hand the assembly a Promise and the
	// prompt renderer would crash interpolating it.
	function guidanceText(block) {
		let text;
		try {
			text = readFileSync(guidancePath, "utf8");
		} catch (error) {
			return `Research tools (research_search, research_fetch, research_browser, career_jobs, research_status) are available through the shared local research broker, but the guidance file is currently unreadable: ${String(error.message || error)}`;
		}
		if (!block) {
			text = text.replace(
				"Native websearch/webfetch have been replaced.",
				"DSH's built-in web_search/web_fetch remain available as a plain-HTTP fallback outside the research pipeline; for real research work prefer the research tools."
			);
		}
		// The OpenCode four-worker line is the 27B subagent cache budget; on
		// this machine the DSH-side budget is five concurrent 27B workers.
		return text.replace(
			"The four-worker limit still applies.",
			"The 27B subagent cache budget (at most five concurrent 27B workers) still applies."
		);
	}

	// Optional guard: the OpenCode hard-block port (default OFF — see header).
	if (blockWebTools) {
		ctx.on("tools/pre-execute", async (exec, next) => {
			if (exec.name in WEB_REDIRECTS) {
				return { kind: "deny", reason: WEB_REDIRECTS[exec.name] };
			}
			return next();
		});
	}

	// The five tools (mirroring OpenCode's wrap: JSON-string result, text render).
	for (const def of TOOLS) {
		ctx.tools.register(defineTool({
			name: def.id,
			description: def.description,
			parameters: def.parameters,
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{ type: "text", text: String(value) }]
			},
			async execute(args, exec) {
				const shared = await getShared();
				const result = await def.call(shared, args, exec);
				return JSON.stringify(result);
			}
		}));
	}
}

export { Config, apply, inject, name };
