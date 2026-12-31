// The harness's side of the browser tools: seven tools, the posture of a session, and a clean end. No browser is started.
// The browser engine itself is tested in opencode-toolkit.
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const HOME = homedir().replaceAll("\\", "/"), AT = pathToFileURL(HOME).href;

const ADAPTER = AT + "/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-browser-tools/index.js";

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
	if (cond) { pass++; console.log("  ok   " + label); }
	else { fail++; console.log("  FAIL " + label + (detail !== undefined ? "  ::  " + detail : "")); }
};


const tmp = mkdtempSync(join(tmpdir(), "dsh-browser-tools-test-"));
console.log("scratch: " + tmp);

// ── fixtures ────────────────────────────────────────────────────────────────

function writePolicy(name, overrides = {}) {
	const base = {
		version: "test.1",
		rollout: { mode: "enforce" },
		egress: { allowedSchemes: ["http", "https"], blockPrivateRanges: true },
		domains: {
			interactive: { mode: "allow", deny: ["mail.google.com", "*bank*"] },
			unattended: { mode: "deny", allow: ["github.com"], allowlistOnly: true }
		},
		actions: {
			stateChanging: "consent", critical: "consent",
			unattended: { stateChanging: "deny", critical: "deny" },
			criticalAlwaysGatesInLogOnly: true, loginWalls: "refuse"
		},
		identity: { attachToRunningBrowser: false, profileDir: "", ephemeralForUnattended: true },
		workers: { strict: true, read_only: true, allowlist_only: false, consent_path: "deny" },
		escalation: { autoHintAfterFails: 2 },
		screenshot: { contextFraction: 0.8, approxImageTokens: 1000, defaultMaxImages: 200 },
		rateLimits: { navigationsPerMinute: 20, toolCallsPerMinute: 60, circuitBreakerDenials: 5, bucketMaxKeys: 5000 },
		audit: { journalDir: join(tmp, "journal-" + name), chainFile: "chain.jsonl", retentionDays: 7, shotsDir: join(tmp, "shots-" + name) },
		snapshot: { textLimit: 6000, maxElements: 400 },
		...overrides
	};
	const file = join(tmp, "policy-" + name + ".json");
	writeFileSync(file, JSON.stringify(base), "utf8");
	return file;
}

// ── 6. DSH adapter shape (fake cordis ctx) ──────────────────────────────────

console.log("\n[adapter] @idris/dsh-browser-tools shape");
{
	const adapter = await import(ADAPTER);
	check("exports Config/apply/inject/name", typeof adapter.apply === "function" && adapter.name === "browser-tools" && Array.isArray(adapter.inject));
	const tools = [], prompts = [];
	const effects = [];
	let asked = 0, answer = "allowed-once";
	const ctx = {
		tools: { register: (t) => { tools.push(t); return () => {}; } },
		inject: (deps, fn) => fn({ systemPrompt: { context: (c) => { prompts.push(c); return () => {}; } } }),
		waterfall: async () => { asked++; return answer; },
		effect: (fn) => { const d = fn(); effects.push(d); return () => {}; },
		provide: () => {}, on: () => {}, get: () => undefined,
	};
	adapter.apply(ctx, { policy: writePolicy("adapter-i") });
	check("eight tools registered", tools.length === 8);
	check("eager engine at mount (policy frozen before any tool call) + disposer registered", effects.length === 1);
	check("tool names", ["browser_open", "browser_snapshot", "browser_act", "browser_find", "browser_extract", "browser_view", "browser_wait", "browser_status"].every((n) => tools.some((t) => t.name === n)));
	check("system-prompt guidance contributed", prompts.length === 1 && prompts[0].name === "browser:policy");
	const statusTool = tools.find((t) => t.name === "browser_status");
	const execI = { agent: { session: { id: "adapters-test-i", requestHeader: () => ({ config: { model: "qwen4-35b-a3b" } }) } }, name: "browser_status" };
	const outI = JSON.parse((await statusTool.execute({}, execI)).text);
	check("interactive posture via adapter", outI.status === "ok" && outI.posture === "interactive" && outI.strict === false);
	const execW = { agent: { session: { id: "adapters-test-w", requestHeader: () => ({ config: { model: "qwen4-35b-a3b-subagent" } }) } }, name: "browser_status" };
	const outW = JSON.parse((await statusTool.execute({}, execW)).text);
	check("worker strict ratchet via adapter", outW.strict === true && outW.posture === "unattended");
	// a subagent's question would stand in a chat that nobody has open: nobody is asked, and it is told no
	const openTool = tools.find((t) => t.name === "browser_open"), byWhom = async (id, more) => { asked = 0; return JSON.parse((await openTool.execute({ url: "https://example.com/account/delete" }, { agent: { session: { id, header: { id, ...more }, requestHeader: () => ({ config: { model: "qwen4-35b-a3b" } }) } }, name: "browser_open" })).text); };
	answer = "rejected";
	const ofMain = await byWhom("adapters-test-main", {}), askedMain = asked, ofSub = await byWhom("adapters-test-sub", { origin: "subagent", delegationDepth: 1 });
	check("the main agent's consent question reaches the user", askedMain === 1 && /rejected/.test(JSON.stringify(ofMain)));
	check("a subagent's does not, and is refused", asked === 0 && ofSub.status !== "ok" && /unavailable/.test(JSON.stringify(ofSub)));
	// headless mount posture
	const tools2 = [];
	const ctx2 = { provide: () => {}, on: () => {}, get: () => undefined, tools: { register: (t) => { tools2.push(t); } }, inject: (d, fn) => fn({ systemPrompt: { context: () => () => {} } }), waterfall: async () => "unavailable", effect: (fn) => { const d = fn(); effects.push(d); return () => {}; } };
	adapter.apply(ctx2, { posture: "unattended", policy: writePolicy("adapter-u") });
	const st2 = tools2.find((t) => t.name === "browser_status");
	const outU = JSON.parse((await st2.execute({}, { agent: { session: { id: "adapters-test-u", requestHeader: () => ({ config: { model: "qwen3.8-flash-next" } }) } }, name: "browser_status" })).text);
	check("headless mount -> unattended posture", outU.posture === "unattended");
	// unattended approval channel -> unavailable -> engine denies fail closed
	const actTool2 = tools2.find((t) => t.name === "browser_act");
	const actOut = JSON.parse((await actTool2.execute({ ref: "@e1" }, { agent: { session: { id: "adapters-test-u2", requestHeader: () => ({ config: { model: "qwen3.8-flash-next" } }) } }, name: "browser_act" })).text);
	check("unattended act without page fails structured (no-page), not a crash", actOut.status === "error" && actOut.code === "no-page");
	// dispose wiring: both mount disposers close their engines without error
	let disposeOk = true;
	for (const d of effects) { try { await d(); } catch { disposeOk = false; } }
	check("mount disposers close engines cleanly", disposeOk && effects.length === 2);
}

// ── summary ─────────────────────────────────────────────────────────────────
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);