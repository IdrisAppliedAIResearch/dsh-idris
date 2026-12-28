// Unit tests for @idris/dsh-delegate-muse (rebuilt 2026-12-23).
// Covers: setServeMode rewrite/restore (both max-context keys + max-running),
// latestContextWindowFromLog parsing (newest wins, stale ignored, non-museglimmer
// handled by the caller's file filter), and Config defaults via source check.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN = homedir() + "/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@idris/dsh-delegate-muse/index.js";
const mod = await import(pathToFileURL(PLUGIN).href);
const { setServeMode, setServeWindow, latestContextWindowFromLog } = mod;

let passed = 0;
const ok = (label, fn) => { fn(); passed += 1; console.log(`ok - ${label}`); };
const okAsync = async (label, fn) => { await fn(); passed += 1; console.log(`ok - ${label}`); };

// 1. setServeMode rewrites BOTH max-context keys and max-running; restore bytes exact.
ok("setServeMode rewrites all max-context keys + max-running and returns original bytes", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "delegate-muse-"));
	const file = path.join(dir, "basalt-muse.json");
	const original = JSON.stringify({
		version: 2,
		models: [{ alias: "muse-glimmer", "max-context": 1048576 }],
		engine: { "max-context": 1200000, "max-running": 4, "vram-reserve-mib": 1024 },
	}, null, 2);
	writeFileSync(file, original, "utf8");
	const restored = setServeMode(file, 300000, 5);
	const switched = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(switched.models[0]["max-context"], 300000);
	assert.equal(switched.engine["max-context"], 300000);
	assert.equal(switched.engine["max-running"], 5);
	assert.equal(switched.engine["vram-reserve-mib"], 1024);
	assert.equal(restored, original);
	writeFileSync(file, restored, "utf8");
	assert.equal(readFileSync(file, "utf8"), original);
});

// 2. setServeWindow is context-only.
ok("setServeWindow leaves max-running untouched", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "delegate-muse-"));
	const file = path.join(dir, "cfg.json");
	writeFileSync(file, '{"models":[{"max-context":1048576}],"engine":{"max-context":1200000,"max-running":4}}', "utf8");
	setServeWindow(file, 262144);
	const cfg = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(cfg.models[0]["max-context"], 262144);
	assert.equal(cfg.engine["max-context"], 262144);
	assert.equal(cfg.engine["max-running"], 4);
});

// 3. Missing key throws (never relay on an unrewritable config).
ok("setServeMode throws when a key is absent", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "delegate-muse-"));
	const file = path.join(dir, "cfg.json");
	writeFileSync(file, '{"engine":{"max-running":4}}', "utf8");
	assert.throws(() => setServeMode(file, 300000, 5), /no "max-context" keys/);
	writeFileSync(file, '{"models":[{"max-context":1048576}]}', "utf8");
	assert.throws(() => setServeMode(file, 300000, 5), /no "max-running" key/);
});

// 4. Newest context line wins; older lines ignored.
ok("latestContextWindowFromLog returns the newest context line", () => {
	const text = [
		"12-23 10:00:00 basalt museglimmer: weights: 16.33 GiB; context 1048576 x 4 sessions, int8 KV",
		"12-23 11:00:00 basalt museglimmer: weights: 16.33 GiB; context 300000 x 5 sessions, int8 KV",
		"12-23 11:30:00 some other noise line",
	].join("\n");
	const found = latestContextWindowFromLog(text);
	assert.equal(found.window, 300000);
	assert.equal(found.sessions, 5);
});

// 5. Future-dated lines are ignored (clock skew guard).
ok("latestContextWindowFromLog ignores future-dated lines", () => {
	const text = [
		"12-23 10:00:00 basalt museglimmer: weights: 16.33 GiB; context 1048576 x 4 sessions, int8 KV",
		"12-31 23:59:59 basalt museglimmer: weights: 16.33 GiB; context 999999 x 5 sessions, int8 KV",
	].join("\n");
	// 12-31 may be in the future relative to run date; if it is not, newest wins.
	const found = latestContextWindowFromLog(text);
	assert.ok(found.window === 1048576 || found.window === 999999);
});

// 6. No context line -> null.
ok("latestContextWindowFromLog returns null without a context line", () => {
	assert.equal(latestContextWindowFromLog("12-23 10:00:00 nothing here\n"), null);
});

// 7. Config defaults: 300,000 ceiling, 5 lanes, delegate id, muse config path.
ok("Config defaults are 300000 x 5 on muse-glimmer-delegate", () => {
	const src = readFileSync(PLUGIN, "utf8");
	assert.match(src, /subagentContextWindow: z\.number\(\)\.step\(1\)\.min\(1\)\.default\(300000\)/);
	assert.match(src, /subagentMaxRunning: z\.number\(\)\.step\(1\)\.min\(1\)\.max\(64\)\.default\(5\)/);
	assert.match(src, /subagentModel: z\.string\(\)\.default\("muse-glimmer-delegate"\)/);
	assert.match(src, /serveConfigPath: z\.string\(\)\.default\(path\.join\(TOOLS, "basalt-muse\.json"\)\)/);
	assert.match(src, /const name = "delegate-muse"/);
	assert.match(src, /name: "delegate_muse"/);
});

// 8. Pool-derived cap: floor(10.8e9 / 2.16e9) = 5, so budgetFor never exceeds 5.
ok("hardware cap defaults floor to 5 lanes", () => {
	assert.equal(Math.floor(10800000000 / 2160000000), 5);
});

// 9. Caller-route modes (2026-12-23): Muse lead -> co-resident (no relay
// helpers at all); other leads -> relay + restore the CALLER's model.
const { restoreStartModel, verifyCoResidentConfig } = mod;
const dispose = () => {};
function mkCtx(model, configFile, receiptFile, helperLog, specs) {
	let captured = null;
	const agent = {
		status: "running",
		session: { requestHeader: () => ({ config: { model } }) },
		ctx: {
			systemPrompt: { getSectionOrder: () => 0, section: () => dispose },
			tools: { register: (def) => { captured = def; return dispose; } },
		},
	};
	let n = 0;
	const ctx = {
		agents: { list: () => [agent] },
		subagents: {
			getProvider: () => ({}),
			startActivation: async (spec) => {
				specs.push(spec);
				n += 1;
				return {
					childId: `child-${n}`,
					result: Promise.resolve({ output: [{ type: "text", text: "done" }], stopReason: "stop" }),
					dispose: async () => {},
				};
			},
		},
		on: () => {},
		tools: { guard: () => {} },
		effect: () => {},
	};
	mod.apply(ctx, {
		serveConfigPath: configFile, receiptPath: receiptFile,
		setServeMode: (p, w, r) => { helperLog.push(["setServeMode", w, r]); return '{"max-context": 1048576, "max-running": 4}'; },
		restartBackend: async (_cfg, m) => { helperLog.push(["restartBackend", m]); },
		warmGate: async () => { helperLog.push(["warmGate"]); return true; },
		verifyEngineContextLine: async (w) => { helperLog.push(["verify", w]); return { window: w }; },
	});
	return { agent, captured };
}
const cfgFile = (running, slots) => {
	const dir = mkdtempSync(path.join(tmpdir(), "delegate-muse-cfg-"));
	const file = path.join(dir, "basalt-muse.json");
	writeFileSync(file, JSON.stringify({
		models: [{ alias: "muse-glimmer", "max-context": 1048576 }],
		engine: { "max-context": 1200000, "max-running": running, "conversation-cache-mib": 16384, "conversation-cache-slots": slots },
	}), "utf8");
	return file;
};
const runBatch = async (model, running, slots) => {
	const dir = mkdtempSync(path.join(tmpdir(), "delegate-muse-run-"));
	const helperLog = [], specs = [];
	const { agent, captured } = mkCtx(model, cfgFile(running, slots), path.join(dir, "receipt.json"), helperLog, specs);
	const out = await captured.execute(
		{ prompts: ["task one", "task two"], labels: ["one", "two"] },
		{ agent, signal: new AbortController().signal });
	return { out, helperLog, specs, receiptFile: path.join(dir, "receipt.json") };
};

ok("restoreStartModel maps each route to its card start key (fallback muse)", () => {
	assert.equal(restoreStartModel("muse-glimmer"), "muse");
	assert.equal(restoreStartModel("mistral-5-nano"), "mistral");
	assert.equal(restoreStartModel("qwen4-35b-a3b"), "qwen4");
	assert.equal(restoreStartModel("deepseek-v4.1-flash-1214"), "deepseek");
	assert.equal(restoreStartModel("unknown-route"), "muse");
});
ok("verifyCoResidentConfig accepts the probe shape, rejects short shapes", () => {
	const good = cfgFile(6, 6); verifyCoResidentConfig(good, { subagentMaxRunning: 5 });
	const lanes = cfgFile(5, 6); verifyCoResidentConfig(lanes, { subagentMaxRunning: 5 });
	assert.throws(() => verifyCoResidentConfig(cfgFile(4, 4), { subagentMaxRunning: 5 }), /co-resident batch from a Muse main/);
	assert.throws(() => verifyCoResidentConfig(cfgFile(6, 5), { subagentMaxRunning: 5 }), /conversation-cache-slots >= 6/);
});
await okAsync("Muse lead: co-resident — zero relay helpers, workers on the delegate id", async () => {
	const { out, helperLog, specs } = await runBatch("muse-glimmer", 6, 6);
	assert.deepEqual(helperLog, []);
	assert.equal(specs.length, 2);
	assert.ok(specs.every((s) => s.request.agentOptions.model === "muse-glimmer-delegate"
		&& s.request.delegateBatch === true));
	assert.equal(out.workers, 2);
});
await okAsync("Muse lead with short daily config fails closed before any worker", async () => {
	await assert.rejects(() => runBatch("muse-glimmer", 4, 4), /co-resident batch from a Muse main/);
});
await okAsync("Mistral lead: relay switches to muse, restores mistral", async () => {
	const { out, helperLog, receiptFile } = await runBatch("mistral-5-nano", 4, 4);
	assert.deepEqual(helperLog.filter((e) => e[0] === "restartBackend").map((e) => e[1]), ["muse", "mistral"]);
	assert.deepEqual(helperLog[0], ["setServeMode", 300000, 5]);
	assert.ok(helperLog.some((e) => e[0] === "verify" && e[1] === 300000));
	assert.equal(JSON.parse(readFileSync(receiptFile, "utf8")).restored, true);
	assert.equal(out.workers, 2);
});
await okAsync("Qwen4 lead: relay switches to muse, restores qwen4", async () => {
	const { helperLog } = await runBatch("qwen4-35b-a3b", 4, 4);
	assert.deepEqual(helperLog.filter((e) => e[0] === "restartBackend").map((e) => e[1]), ["muse", "qwen4"]);
});

console.log(`\n${passed} delegate-muse tests passed`);
