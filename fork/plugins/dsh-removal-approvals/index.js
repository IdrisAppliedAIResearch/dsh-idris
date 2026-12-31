// @idris/dsh-removal-approvals
//
// Machine-local DSH plugin — a port of the OpenCode "removal-approvals"
// plugin (~\.config\opencode\plugins\removal-approvals.js) onto
// DSH's native primitives:
//
//   OpenCode concept                     DSH primitive used here
//   ──────────────────────────────────────────────────────────────
//   permission "deletion": "ask"        plugin config `policy` (own knob,
//                                        independent of the session's general
//                                        approval policy, like the separate
//                                        OpenCode `deletion` permission key)
//   tool.execute.before guard           `tools/pre-execute` waterfall gate
//   context.ask({permission:'deletion'})` `approval/request` waterfall
//                                        (the same channel sandbox-escalation
//                                        asks use — the existing approval card
//                                        in the web GUI answers it)
//   experimental.chat.system.transform  `systemPrompt` context contribution
//   approved_removal tool               same tool, registered via
//                                        ctx.tools.register(defineTool(...))
//   continue_loop_on_deny               the deny reason texts instruct the
//                                        agent to leave the target untouched,
//                                        not retry, and continue authorized work
//
// The gate has its own policy (mirroring OpenCode's independent `deletion`
// permission key, which sat alongside the general one):
//   ask    detected removals pause for the user's one-shot approval before
//          execution; bundled/wildcard commands are rejected before the prompt
//   never  removals are rejected without prompting (fail-closed, headless)
//   off    the gate is disabled; commands run ungated (the explicit
//          approved_removal tool still asks — its contract is to ask)
//
// Mounted by a profile's (or the home) cordis.patch.yml entry:
//   - id: removal-approvals
//     name: "@idris/dsh-removal-approvals"
//     config:
//       policy: ask

import { spawn } from "node:child_process";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { scopeTarget } from "@deepseek-ai/dsh-scope";
import { lstatSync, promises as fsp, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join as pathJoin, resolve as pathResolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

// owner-lock: while the owner's lock is on, an Allow counts only with Face ID or the password. Off, or not installed: no difference.
const OWNER_LOCK = pathJoin(process.env.LOCALAPPDATA ?? pathJoin(homedir(), "AppData", "Local"), "owner-lock");
let ownerLock = null;
/** The lock's program, or null. It is looked for with each question until it is there, so it may be installed later. */
const ownersLock = async () => ownerLock ??= await import(pathToFileURL(pathJoin(OWNER_LOCK, "app", "lib", "guard.mjs")).href).then(({ OwnerGuard }) => new OwnerGuard(), () => null);
/** The lock's program is missing or broken. If the lock is on, or its switch cannot be read, that means no. */
function ownerLockIsOn() { try { return !/"on"\s*:\s*false/.test(readFileSync(pathJoin(OWNER_LOCK, "live", "live.json"), "utf8")); } catch (error) { return error.code !== "ENOENT"; } }
async function withOwner(request, call, ask) { const lock = await ownersLock(); return lock !== null ? await lock.question(request, call, ask) : ownerLockIsOn() ? "unproven" : await ask(request); }

// ── single-target validation (ported verbatim from the OpenCode plugin) ──────

// Hard single-target rule: one approved_removal call removes exactly one
// target (one file, or one folder with -Recurse). Bundled multi-target,
// wildcard and multi-statement commands are rejected before the approval
// prompt, because the mobile approval card cannot be scrolled and long bundled
// commands hide targets.
const TARGET_PARAMS = new Set(["literalpath", "path", "include"]);
const VALUE_PARAMS = new Set(["erroraction", "errorvariable", "outvariable", "outfile", "warningaction", "warningvariable", "informationaction", "progressaction", "credential", "stream", "version", "verbose", "debug"]);
const SHELL_VERBS = new Set(["rm", "del", "erase", "unlink", "rd", "rmdir"]);
const DELETE_VERB = /\b(?:Remove-Item|Remove-ItemProperty|Clear-RecycleBin|rm|rmdir|rd|del|erase|unlink)\b|\bgit\s+(?:rm\b|clean\b|reset\s+--hard\b|branch\s+-(?:d|D)\b)|\bshutil\.rmtree\s*\(|\bos\.(?:remove|unlink|rmdir)\s*\(|\bfs\.(?:rm|unlink|rmdir)(?:Sync)?\s*\(|\b(?:File|Directory)\]::Delete\b/i;

function statements(command) {
	const out = [];
	let cur = "";
	let quote = null;
	for (const ch of String(command)) {
		if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
		if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
		if (ch === ";" || ch === "&" || ch === "\n") { out.push(cur); cur = ""; continue; }
		cur += ch;
	}
	out.push(cur);
	return out;
}

function countTargets(stmt) {
	const tokens = [];
	const re = /'((?:[^']|'')*)'|"((?:[^"]|"")*)"|\S+/g;
	for (let m; (m = re.exec(stmt)) !== null; ) {
		const raw = m[0];
		const quoted = m[1] !== undefined || m[2] !== undefined;
		if (quoted) {
			const value = m[1] !== undefined ? m[1] : m[2];
			tokens.push({ value, flag: false, wildcard: /[*?\[]/.test(value) });
			continue;
		}
		for (const part of raw.split(",")) {
			const p = part.trim();
			if (p === "") continue;
			tokens.push({ value: p, flag: p.startsWith("-"), wildcard: /[*?\[]/.test(p) });
		}
	}
	const verbIdx = tokens.findIndex((t) =>
		!t.flag && (
			/^(?:Remove-Item|Remove-ItemProperty|Clear-RecycleBin)$/i.test(t.value)
			|| SHELL_VERBS.has(t.value.toLowerCase())
			|| t.value.toLowerCase() === "git"
			|| /shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)/.test(t.value)));
	if (verbIdx === -1) return null;
	const git = tokens[verbIdx].value.toLowerCase() === "git";
	const shellStyle = git || SHELL_VERBS.has(tokens[verbIdx].value.toLowerCase());
	let count = 0;
	let collecting = false;
	let skipValue = false;
	let seenParam = false;
	for (let i = (git ? verbIdx + 2 : verbIdx + 1); i < tokens.length; i++) {
		const t = tokens[i];
		if (t.flag) {
			const param = t.value.replace(/^-+/, "").toLowerCase();
			seenParam = true;
			if (TARGET_PARAMS.has(param)) collecting = true;
			else if (VALUE_PARAMS.has(param)) { collecting = false; skipValue = true; }
			else collecting = false;
			continue;
		}
		if (skipValue) { skipValue = false; continue; }
		if (shellStyle || collecting || !seenParam) {
			count += 1;
			if (t.wildcard) return { count, wildcard: true };
		}
	}
	return { count, wildcard: false };
}

// Characters without a picture of their own, or ones that turn the reading direction around, would show the user another target
// than the one that goes. A whole emoji may contain some.
const HIDDEN = /[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]--[ \t\r\n]]/gv;
function hiddenCharacters(text) {
	const found = [...new Set(String(text ?? "").replace(/\p{RGI_Emoji}/gv, "").match(HIDDEN) ?? [])].map((c) => c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0"));
	if (found.length === 0) return null;
	return "Removal rejected: the command or the reason contains hidden characters (U+" + found.join(", U+") + "), so the user would not see what they are asked about. If one belongs to the name of the target, spell it out, for example: "
		+ "$c=[char]::ConvertFromUtf32(0x" + found[0] + "); Remove-Item -LiteralPath \"C:\\folder\\one$" + "{c}two.txt\"";
}

function removalViolation(command) {
	const hidden = hiddenCharacters(command);
	if (hidden !== null) return hidden;
	const stmts = statements(command).map((s) => s.trim()).filter((s) => s !== "");
	const verbStmts = stmts.filter((s) => DELETE_VERB.test(s));
	if (verbStmts.length === 0) return null;
	if (verbStmts.length > 1) return `Bundled removal rejected: ${verbStmts.length} separate deletion statements in one command. Each approved_removal call removes exactly one target - one file, or one folder with -Recurse. Split it into separate calls, one per target.`;
	const result = countTargets(verbStmts[0]);
	if (result === null) return null;
	if (result.wildcard) return "Wildcard/glob target rejected: each approved_removal call names exactly one explicit file or folder. List the files explicitly and use one call per target.";
	if (result.count > 1) return `Bundled removal rejected: ${result.count} targets in one command. Each approved_removal call removes exactly one target - one file, or one folder with -Recurse. Split it into ${result.count} separate calls, one per target.`;
	return null;
}

// ── judge: pure-code verdicts (no model call, no I/O in judgeDecision) ─────
//
// AUTO   := NOT protected(target) AND ( target in recommendedScratchList(task)
//        OR ( target in scratchRoots AND createdThisRun ) )
// REVIEW := everything else.  Default-deny: not clearly safe => REVIEW.
//
// THE PROTECTED LIST IS A HARD WALL: nothing - including the stubbed llm
// upgrader - may ever AUTO-delete a protected target. The built-in floor
// (BUILTIN_*) lives in code and can only be extended by config, never removed.

function normPath(p) {
	return String(p ?? "").replace(/\//g, "\\").replace(/\\{2,}/g, "\\").replace(/\\+$/, "").toLowerCase();
}
/** Prefix containment with boundary semantics. A root ending in "-" matches
 *  any longer name (e.g. ...\Temp\dsh- matches dsh-spill-x and dsh-subprocess-x,
 *  NOT dshX and NOT dsp-spill-x - the p/h distinction is real); any other root
 *  matches the dir itself or a child (...\Temp\opencode matches opencode\a,
 *  NOT opencode-logs). Case-insensitive, backslash-normalized. */
function inPrefix(target, root) {
	const t = normPath(target);
	const r = normPath(root);
	if (r.endsWith("-")) return t.startsWith(r);
	return t === r || t.startsWith(r + "\\");
}
/** protected(target) = path under a protected prefix, OR a folder that
 *  contains one, OR a protected extension. The config lists EXTEND the
 *  built-in code floor; a config mistake cannot remove the wall. */
function isProtected(target, cfg) {
	const c = cfg ?? {};
	const prefixes = [...BUILTIN_PROTECTED_PREFIXES, ...(c.protectedPrefixes ?? [])];
	const exts = [...BUILTIN_PROTECTED_EXTENSIONS, ...(c.protectedExtensions ?? [])];
	const t = normPath(target);
	if (prefixes.some((p) => inPrefix(t, p) || inPrefix(p, t))) return true;
	const dot = t.lastIndexOf(".");
	const ext = dot > 0 ? t.slice(dot) : "";
	return ext !== "" && exts.some((e) => normPath(e) === ext);
}
/** birthtimeMs/runStartMs: epoch ms. runStartMs comes from
 *  exec.agent.session.header.createdAt (the session/task start). */
function createdThisRun(birthtimeMs, runStartMs) {
	return typeof birthtimeMs === "number" && typeof runStartMs === "number" &&
		birthtimeMs >= runStartMs - CLOCK_SKEW_MS;
}

/**
 * Pure verdict for one detected single-target removal. No I/O, no model call.
 * target: resolved absolute path. recommended: the task's recommend-cleanup
 * paths (action "delete"; explicit paths only - the contract forbids globs).
 * cfg: { protectedPrefixes, protectedExtensions, scratchRoots }.
 * times: { birthtimeMs (fs.stat of the target), runStartMs (header.createdAt) }.
 * Any missing input fails to REVIEW (default-deny).
 */
function judgeDecision(target, recommended, cfg, times) {
	if (typeof target !== "string" || target === "")
		return { verdict: "REVIEW", protected: false, reason: "target could not be named; default-deny" };
	if (isProtected(target, cfg))
		return { verdict: "REVIEW", protected: true, reason: "target is under a protected prefix, contains one or has a protected extension - hard wall, never AUTO" };
	const t = normPath(target);
	const rec = (recommended ?? []).map(normPath);
	if (rec.includes(t))
		return { verdict: "AUTO", protected: false, reason: "target is on the task's recommend-cleanup list (action delete) and is not protected" };
	if ((cfg?.scratchRoots ?? []).some((r) => inPrefix(t, r))) {
		if (createdThisRun(times?.birthtimeMs, times?.runStartMs))
			return { verdict: "AUTO", protected: false, scratch: true, reason: "target is inside a configured scratch root and was created this run" };
		return { verdict: "REVIEW", protected: false, reason: "target is inside a scratch root but was not created this run" };
	}
	return { verdict: "REVIEW", protected: false, reason: "target is not on the recommend list nor provably this-run scratch; default-deny" };
}

const look = (path) => { try { return lstatSync(path).isSymbolicLink() ? "link" : "there"; } catch (error) { return error.code === "ENOENT" ? "nothing" : "unclear"; } };

// Where a path really is, with `..`, short names and links resolved. A path that does not exist yet goes on from its nearest
// existing folder. Null when that is not certain: a network path or \\?\, a second colon, a name that ends with a dot or a
// space (Windows drops them), or a broken link.
function realPath(text) {
	const path = String(text).replace(/\//g, "\\");
	if (!/^[a-z]:\\[^:*?"<>|\0-\x1f]*$/i.test(path) || /\\(?!\.\.?(?:\\|$))[^\\]*[. ](?:\\|$)/.test(path)) return null;
	const rest = [];
	for (let at = pathResolve(path); ; at = dirname(at)) {
		try {
			const real = pathJoin(realpathSync.native(at), ...rest);
			return /^[a-z]:\\/i.test(real) ? real : null;
		} catch (error) {
			if (error.code !== "ENOENT" || look(at) !== "nothing" || dirname(at) === at) return null;
			rest.unshift(basename(at));
		}
	}
}
/** AUTO must also hold for where the target really is. This can only make a
 *  verdict stricter. A scratch root that is itself a link does not count. The
 *  links inside a target need no look: removing a folder removes them, never
 *  what they lead to. */
function confirmAuto(v, target, cfg) {
	const review = (reason, wall) => ({ verdict: "REVIEW", protected: wall, reason });
	const resolved = (paths) => paths.map(realPath).filter((path) => path !== null);
	const real = realPath(target);
	if (real === null) return review("cannot tell where the target really is; default-deny", false);
	const prefixes = cfg?.protectedPrefixes ?? [];
	if (isProtected(real, { ...cfg, protectedPrefixes: [...prefixes, ...resolved([...BUILTIN_PROTECTED_PREFIXES, ...prefixes])] }))
		return review("target really is in a protected place, however it is written - hard wall, never AUTO", true);
	const roots = (cfg?.scratchRoots ?? []).filter((root) => ["there", "nothing"].includes(look(pathResolve(root))));
	if (v.scratch === true && !resolved(roots).some((root) => inPrefix(real, root)))
		return review("target is written as if it were inside a scratch root, but leads out of it", false);
	return v;
}

// What PowerShell would still change in a text, by the quotes around it. Then nobody can tell here which target it means.
const CHANGES = { "'": /''|[\u2018-\u201b]/, '"': /""|[$`\u201c-\u201e]/, "": /[$`'"\u2018-\u201e]/ };
// A deletion in a script has its target in the script's own text.
const SCRIPT_REMOVAL = /shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)/i;
/** Copy of the countTargets tokenizer (kept in sync by hand; countTargets
 *  stays byte-identical per the backward-compat constraint), plus `changes`. */
function tokenize(stmt) {
	const tokens = [];
	const re = /'((?:[^']|'')*)'|"((?:[^"]|"")*)"|\S+/g;
	for (let m; (m = re.exec(stmt)) !== null; ) {
		const raw = m[0];
		const quoted = m[1] !== undefined || m[2] !== undefined;
		if (quoted) {
			const value = m[1] !== undefined ? m[1] : m[2];
			tokens.push({ value, flag: false, wildcard: /[*?\[]/.test(value), changes: CHANGES[raw[0]].test(value) });
			continue;
		}
		for (const part of raw.split(",")) {
			const p = part.trim();
			if (p === "") continue;
			tokens.push({ value: p, flag: p.startsWith("-"), wildcard: /[*?\[]/.test(p), changes: CHANGES[""].test(p) });
		}
	}
	return tokens;
}
/** The single literal target of a verified single-target removal command, or
 *  null (=> the gate REVIEWs: an unnameable target is not clearly safe). */
function extractTarget(command) {
	const stmts = statements(command).map((s) => s.trim()).filter((s) => s !== "");
	const verbStmt = stmts.find((s) => DELETE_VERB.test(s));
	if (verbStmt === undefined) return null;
	const res = countTargets(verbStmt);
	if (res === null || res.wildcard || res.count !== 1) return null;
	const tokens = tokenize(verbStmt);
	const verbIdx = tokens.findIndex((t) =>
		!t.flag && (
			/^(?:Remove-Item|Remove-ItemProperty|Clear-RecycleBin)$/i.test(t.value)
			|| SHELL_VERBS.has(t.value.toLowerCase())
			|| t.value.toLowerCase() === "git"
			|| /shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)/.test(t.value)));
	if (verbIdx === -1) return null;
	const git = tokens[verbIdx].value.toLowerCase() === "git";
	const shellStyle = git || SHELL_VERBS.has(tokens[verbIdx].value.toLowerCase());
	let collecting = false, skipValue = false, seenParam = false;
	for (let i = (git ? verbIdx + 2 : verbIdx + 1); i < tokens.length; i++) {
		const t = tokens[i];
		if (t.flag) {
			const param = t.value.replace(/^-+/, "").toLowerCase();
			seenParam = true;
			if (TARGET_PARAMS.has(param)) collecting = true;
			else if (VALUE_PARAMS.has(param)) { collecting = false; skipValue = true; }
			else collecting = false;
			continue;
		}
		if (skipValue) { skipValue = false; continue; }
		if (shellStyle || collecting || !seenParam) { // the single counted token
			const rest = verbStmt.replace(t.value, "");
			return t.changes || SCRIPT_REMOVAL.test(rest) || (/\bcmd\b/i.test(rest) && t.value.includes("%")) ? null : t.value; // cmd changes %names%
		}
	}
	return null;
}
/** A path that belongs to no folder, because it is written in full. */
const inFull = (path) => /^(?:[a-z]:[\\/]|\\\\)/i.test(path ?? "");
/** Where a call runs: in the folder it names, or in the one its session works in now, which the agent can change. */
function folderOf(agent, args) {
	const events = agent?.session?.snapshotEvents?.() ?? [], said = args?.workdir;
	let own = agent?.session?.header?.cwd;
	for (let i = events.length - 1; i >= 0; i -= 1) if (events[i].type === "working-directory/change") { own = events[i].data.cwd; break; }
	if (typeof said !== "string" || said === "") return own;
	return inFull(said) ? said : own === undefined ? undefined : pathResolve(own, said);
}
/** A call as its question shows it: with its folder if it names one, or if it removes something that is not written in full. */
function withFolder(agent, args, removal) {
	const folder = folderOf(agent, args);
	const needed = Boolean(args?.workdir) || (removal && typeof args?.command === "string" && !inFull(extractTarget(args.command)));
	return needed && folder !== undefined ? { ...args, workdir: folder } : args;
}
/** The removal target of a gate exec: shell tools via extractTarget on their
 *  command text; non-shell removal tools via their path-ish arguments, or -
 *  when the args carry shell text (approved_removal's { command, reason }) -
 *  via extractTarget on that text (the M1 fallback). Relative paths resolve
 *  against the session cwd; anything unresolvable or unnameable => undefined
 *  => REVIEW (fail-safe: an unnameable target is never AUTO). */
function deletionTarget(exec) {
	let raw;
	if (SHELL_TOOL_NAMES.includes(exec.name)) raw = extractTarget(shellCommandOf(exec));
	else {
		const a = exec.arguments ?? {};
		for (const k of ["literalpath", "path", "file", "directory"])
			if (typeof a[k] === "string" && a[k] !== "") { raw = a[k]; break; }
		// M1 fallback: the approved_removal tool's args are { command, reason }
		// - the target is not a dedicated arg but lives inside args.command, so
		// scan the shell text (4-key scan first; this only fires when it found
		// nothing). extractTarget returns null for an unnameable command (=>
		// undefined => REVIEW), so the fallback can never invent an AUTO target.
		if (raw === undefined && typeof a.command === "string") raw = extractTarget(a.command);
	}
	if (raw === undefined || raw === null) return undefined;
	if (/^~(?=[\\/]|$)/.test(raw)) return undefined; // the home folder for PowerShell, not one below the cwd
	if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\")) return raw;
	// Another folder first, and a relative target is no longer below the session's cwd.
	if (/(?:^|[\s;&|({])(?:cd|chdir|sl|pushd|popd|(?:set|push|pop)-location)(?=[\s;]|$)/i.test(String(exec.arguments?.command ?? ""))) return undefined;
	const cwd = folderOf(exec.agent, exec.arguments);
	return cwd ? pathResolve(cwd, raw) : undefined; // no cwd => cannot prove safe => REVIEW
}

/** Pure: the persisted SessionHeader is the authoritative scope source
 *  (SessionHeader: origin?: 'subagent', delegationDepth?: number, validated
 *  at the session boundary). Mirrors dsh-workspace-changes' convention:
 *  origin === "subagent" || (delegationDepth ?? 0) > 0; parentSession alone
 *  must NOT be a signal (a main-chat fork has it but is not a subagent).
 *  'unknown' = no header available; the caller fails safe. */
function agentScopeHeader(header) {
	if (header === null || header === void 0) return "unknown";
	if (header.origin === "subagent" || (header.delegationDepth ?? 0) > 0) return "subagent";
	return "main";
}
/** Gate-time wrapper. Primary: exec.agent.session.header.
 *  Fallback 1 (header not directly available): the runtime depth accounting
 *  dsh-tool-schedule/dsh-schedule use - delegationDepthOf() from
 *  @deepseek-ai/dsh-subagent (loaded dynamically so a missing package can
 *  never break plugin load for ask/never/off profiles).
 *  Fallback 2 (still unprovable): FAIL TO "subagent" - the dangerous
 *  misread is subagent-as-main (would gain AUTO rights); main-as-subagent
 *  only denies and never touches a file. */
async function agentScope(exec) {
	const scope = agentScopeHeader(exec?.agent?.session?.header);
	if (scope !== "unknown") return scope;
	try {
		const mod = await import("@deepseek-ai/dsh-subagent");
		if (exec?.agent && mod.delegationDepthOf(exec.agent) > 0) return "subagent";
	} catch { /* package or agent shape unavailable */ }
	return "subagent";
}

// ── judge: audit / pending-review / recommend-cleanup plumbing ──────────────
// Failure-safe by design: a log error must never break the gate and must
// never influence the verdict (the verdict is computed BEFORE the write; a
// failed write only drops the log line). All files live under JUDGE_LOG_DIR.

/** Whether this call belongs to a subagent or a teammate that may not remove anything. Nobody has their chat open: a question
 *  in it would leave them standing, and with them everybody who waits for them. DSH refuses their other questions as well. */
async function leavesRemovals(exec, cfg) { return (cfg?.subagentPolicy ?? "never") === "never" && await agentScope(exec) === "subagent"; }

function runIdOf(exec) { return exec.agent?.session?.header?.id ?? "unknown-run"; }
/** Failure-safe append to audit.jsonl: every decision (target, verdict,
 *  reason, escalated?, left?). */
async function appendJudgeLog(entry) {
	try {
		await fsp.mkdir(JUDGE_LOG_DIR, { recursive: true });
		await fsp.appendFile(pathJoin(JUDGE_LOG_DIR, "audit.jsonl"), JSON.stringify({ ts: Date.now(), ...entry }) + "\n", "utf8");
	} catch { /* audit failure is swallowed by design */ }
}
/** Unattended REVIEW: the target is LEFT UNTOUCHED and appended to the
 *  pending-review list (pending.jsonl), which the task's final cleanup line
 *  surfaces. */
async function appendPendingReview(target, verdict, exec, scope) {
	await appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: scope, tool: exec.name,
		target: target ?? null, verdict: "REVIEW", reason: verdict.reason, escalated: false, left: true });
	try {
		await fsp.mkdir(JUDGE_LOG_DIR, { recursive: true });
		await fsp.appendFile(pathJoin(JUDGE_LOG_DIR, "pending.jsonl"),
			JSON.stringify({ ts: Date.now(), runId: runIdOf(exec), target: target ?? null, reason: verdict.reason }) + "\n", "utf8");
	} catch { /* pending-log failure is swallowed; the deny reason still tells the agent */ }
}
/** Pure parse/validate/filter of the recommend-cleanup list. Run-bound shape
 *  (m1): { runId: string, items: [ { path, action: 'delete'|'keep'|'unsure' }
 *  ] }. Returns { runId, paths } where paths are the action-"delete" items
 *  with explicit (non-glob) paths - only those unlock AUTO; keep/unsure =>
 *  REVIEW. Malformed text, or a missing/invalid runId or items array => []
 *  (an unbound or unreadable list is default-deny). */
function parseRecommendedList(text) {
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		if (typeof parsed.runId !== "string" || !Array.isArray(parsed.items)) return [];
		return {
			runId: parsed.runId,
			paths: parsed.items
				.filter((it) => it && typeof it.path === "string" && it.action === "delete" && !/[?*[]/.test(it.path))
				.map((it) => it.path)
		};
	} catch { return []; }
}
/** The calling run's recommend-cleanup list (the main agent writes it bound
 *  to its own session id as runId; the gate reads it bound to ITS OWN run, so
 *  another session's list can never AUTO this run's paths). dir defaults to
 *  JUDGE_LOG_DIR (tests may point at a temp dir). Unreadable/stale(>24h) =>
 *  []; malformed, or missing runId/items => []; a mismatched or unknown
 *  runId => [] (default-deny). Otherwise: the delete-only non-glob paths. */
async function readRecommendedList(runId, dir = JUDGE_LOG_DIR) {
	try {
		const p = pathJoin(dir, "recommended.json");
		const st = await fsp.stat(p);
		if (Date.now() - st.mtimeMs > RECOMMENDED_STALE_MS) return [];
		const parsed = parseRecommendedList(await fsp.readFile(p, "utf8"));
		if (Array.isArray(parsed) || parsed.runId === undefined || parsed.runId !== runId) return [];
		return parsed.paths;
	} catch { return []; }
}
/** fs birthtime of the target (epoch ms); undefined on any failure - a
 *  missing target makes createdThisRun fail => REVIEW (default-deny). */
async function statBirthtimeMs(target) {
	try { return (await fsp.stat(target)).birthtimeMs; } catch { return undefined; }
}

/**
 * STUB - llmUpgrade is OUT OF SCOPE (cfg.llmUpgrade defaults to false and the
 * headless profile sets it false). Contract for a future implementation:
 * given a REVIEW verdict it may call a local model to re-adjudicate whether
 * the target is safe to delete. HARD WALL: the gate re-checks
 * isProtected(target, cfg) after any upgrade - no upgrade, ever, crosses the
 * protected wall. The stub performs no model call and never upgrades.
 */
async function llmUpgrade(ctx, exec, target, verdict) {
	void ctx; void exec; void target; void verdict;
	return null; // STUB: out of scope - always REVIEW, no model call.
}

/**
 * The `judge` policy core (shared by the pre-execute gate and the
 * approved_removal tool): pure-code verdict, then AUTO = allow (no human) or
 * REVIEW = escalate through the EXISTING approval channel.
 *
 * Interactive vs unattended is decided by the channel's own answer - no
 * polling, no timers: an answerer (web GUI card / ACP channel) present
 * answers (allowed-once/rejected/cancelled); no answerer (unattended
 * headless run) => the waterfall's "unavailable" fallback => leave the file
 * + pending-review log + deny with a report instruction. NO stall.
 */
async function judgeGate(ctx, exec, cfg, autoRunner) {
	const scope = await agentScope(exec);
	// Subagent pin: subagents use subagentPolicy (default 'never'); they
	// never run judge, so a subagent can never delete - even its own scratch.
	if (await leavesRemovals(exec, cfg)) {
		void appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: "subagent", tool: exec.name,
			target: deletionTarget(exec) ?? null, verdict: "DENIED-SUBAGENT",
			reason: "subagentPolicy: never - subagents cannot delete", escalated: false, left: false });
		return {
			kind: "deny",
			reason: SUBAGENT_DENIAL
		};
	}
	// Single-target validation - EXACTLY as in 'ask' (unchanged rule).
	const command = shellCommandOf(exec);
	if (command !== undefined) {
		const violation = removalViolation(command);
		if (violation !== null)
			return { kind: "deny", reason: `${violation} The target was not touched. Split the removals into separate one-target commands, one per target.` };
	}
	// Pure verdict (all inputs failure-safe; anything unknown => REVIEW).
	const target = deletionTarget(exec);
	const recommended = await readRecommendedList(runIdOf(exec)); // => [] on any failure (incl. run-bound mismatch)
	const birthtimeMs = target !== undefined ? await statBirthtimeMs(target) : undefined; // => undefined on failure
	// session/task start (n1): a missing createdAt stays undefined =>
	// createdThisRun false => REVIEW. The old '?? 0' was a fail-open edge:
	// 0 would have made any birthtime "created this run".
	const runStartMs = exec.agent?.session?.header?.createdAt;
	let v = judgeDecision(target ?? "", recommended, cfg, { birthtimeMs, runStartMs });
	// Optional LLM upgrade - stub, off by default; the wall is re-checked HERE.
	if (v.verdict === "REVIEW" && cfg.llmUpgrade === true) {
		const upgraded = await llmUpgrade(ctx, exec, target, v); // stub: always null
		if (upgraded === "AUTO" && target !== undefined && !isProtected(target, cfg))
			v = { ...v, verdict: "AUTO", reason: "upgraded by llmUpgrade (protected wall re-checked by the gate)" };
	}
	if (v.verdict === "AUTO") v = confirmAuto(v, target, cfg);
	// Subagents are NEVER AUTO: under subagentPolicy 'ask' a subagent
	// escalates like REVIEW even when the pure verdict is AUTO.
	if (scope === "subagent" && (cfg.subagentPolicy ?? "never") === "ask" && v.verdict === "AUTO")
		v = { ...v, verdict: "REVIEW", reason: "subagents cannot delete (subagentPolicy: ask) - AUTO downgraded to REVIEW" };
	if (v.verdict === "AUTO") {
		void appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: scope, tool: exec.name,
			target: target ?? null, verdict: "AUTO", reason: v.reason, escalated: false, left: false });
		// AUTO: the gate allows - no human, but only because the single target
		// is nameable (deletionTarget) and the pure verdict cleared it; an
		// unnameable target is REVIEW, never AUTO. (autoRunner: approved_removal
		// executes its exact command here; pre-execute just allows.)
		if (autoRunner !== undefined) return autoRunner();
		return { kind: "allow" };
	}
	// REVIEW: escalate to the EXISTING approval channel (the same waterfall
	// the 'ask' path uses - the existing approval card answers it).
	const req = {
		agent: exec.agent,
		toolName: exec.name,
		...exec.callId !== void 0 ? { callId: exec.callId } : {},
		reason: `Removal approval (judge REVIEW): ${v.reason}\n${askReason(exec)}`,
		signal: exec.signal
	};
	const outcome = await approvalDecision(ctx, exec, req);
	switch (outcome) {
		case "allowed-once":
			void appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: scope, tool: exec.name,
				target: target ?? null, verdict: "REVIEW", reason: v.reason, escalated: true, left: false, outcome: "allowed-once" });
			if (autoRunner !== undefined) return autoRunner();
			return { kind: "allow" };
		case "unproven":
			return { kind: "deny", reason: denialText(exec.name, "It was allowed, but nobody confirmed that with Face ID or the password, so it does not count. The target was not touched.") };
		case "unavailable":
			// Unattended: leave the file untouched, append the pending-review
			// entry, deny with a report instruction. NO stall.
			await appendPendingReview(target, v, exec, scope);
			return {
				kind: "deny",
				reason: `Removal of ${target ?? "the target"} was judged REVIEW (${v.reason}) and no approval channel is available in this unattended run, so the target was LEFT UNTOUCHED and appended to the pending-review log (${pathJoin(JUDGE_LOG_DIR, "pending.jsonl")}). Report it in your final cleanup line as a pending-review item. Do not retry the removal; continue the remaining authorized work.`
			};
		case "rejected":
			void appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: scope, tool: exec.name,
				target: target ?? null, verdict: "REVIEW", reason: v.reason, escalated: true, left: false, outcome: "rejected" });
			return { kind: "deny", reason: denialText(exec.name, "the user rejected this removal. The target was not touched.") };
		case "cancelled":
			void appendJudgeLog({ kind: "audit", runId: runIdOf(exec), agent: scope, tool: exec.name,
				target: target ?? null, verdict: "REVIEW", reason: v.reason, escalated: true, left: false, outcome: "cancelled" });
			return { kind: "deny", reason: denialText(exec.name, "the removal approval was cancelled. The target was not touched.") };
		default:
			return {
				kind: "deny",
				reason: `tool "${exec.name}" performs a removal that requires approval, but no approval channel is available, so the request fails closed. The target was not touched. Do not attempt an unapproved alternative removal; report the step as blocked and continue the remaining authorized work.`
			};
	}
}

// ── removal detection (the tool.execute.before guard, best-effort by design) ─

// A best-effort guard for recognizable deletion operations, not a shell
// sandbox (same stance as the OpenCode original): it catches the usual
// deletion verbs, script-language deletion calls, uninstallers, SQL DDL/DML,
// and HTTP DELETE requests. Clever obfuscation can slip past it — the prompt
// policy tells the agent never to hide a deletion in another tool or script.
const REMOVAL_SHELL_RES = [
	/(?:^|[\s;&|("'])(?:remove-item|clear-recyclebin|rm|rmdir|rd|del|erase|unlink|remove-itemproperty)(?:\.exe)?\s/i,
	/\b(?:shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)(?:Sync)?|\.(?:unlink|rmdir))\s*\(/i,
	// .NET deletion calls: the combined \b-prefixed group from the OpenCode
	// original cannot match a leading '[' (no word boundary precedes a
	// non-word char), so the .NET form gets its own pattern here.
	/\[(?:System\.IO\.)?(?:File|Directory)\]::Delete\s*\(/i,
	/\bgit\s+(?:rm\b|clean\b|reset\s+--hard\b|branch\s+-(?:d|D)\b)/i,
	/\b(?:npm|pip|pip3|winget|choco)\s+(?:uninstall|remove)\b/i,
	/\b(?:DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/i,
	/(?:-X\s*|--request[=\s]+|-Method\s+|method\s*[:=]\s*["']?)DELETE\b/i
];
/** Tool names whose commands carry shell text in `command`. */
const SHELL_TOOL_NAMES = ["pwsh", "bash"];
/** Tool-name fragment that marks a tool whose very purpose is a removal. */
const REMOVAL_TOOL_NAME = /(?:^|_)(?:delete|remove|trash|purge|uninstall)(?:_|$)/i;

function detectsRemoval(name, args) {
	if (name === "approved_removal") return false; // the tool gates itself in execute()
	if (REMOVAL_TOOL_NAME.test(name)) return true;
	if (!SHELL_TOOL_NAMES.includes(name)) return false;
	const s = String(args?.command ?? "");
	return REMOVAL_SHELL_RES.some((re) => re.test(s));
}

function shellCommandOf(exec) {
	if (!SHELL_TOOL_NAMES.includes(exec.name)) return undefined;
	return String(exec.arguments?.command ?? "");
}

function askReason(exec) {
	const command = shellCommandOf(exec);
	if (command !== undefined) return `Removal approval: the command below removes data (one target).\n${command}`;
	const args = safePreview(exec.arguments);
	return `Tool ${exec.name} removes or discards data and requires approval.${args === "" ? "" : `\nArguments: ${args}`}`;
}

function safePreview(value) {
	try {
		const text = JSON.stringify(value ?? {});
		return text.length > 500 ? `${text.slice(0, 500)}…` : text;
	} catch {
		return "";
	}
}

function denialText(tool, detail) {
	return `Removal of the target was not approved: ${detail} Leave the target untouched. Never retry the denied removal through another command or tool. Continue the remaining authorized work and report the denied step as skipped or blocked.`;
}

const SUBAGENT_DENIAL = "Nothing was removed, and nobody was asked: you work for another agent, and only the main agent removes things. Leave the target where it is, do not try it in another way, and go on with your work; to start afresh, take a new folder or a new file name. List the target at the end of your last message to the agent that you work for: its full path, with delete, keep or unsure. If your command removes nothing, the guard has taken a word in it for a removal: put it differently.";

// ── model-facing policy text (the system-transform port) ─────────────────────

// `true` also tells the model that it needs no permission for anything else. It is WORK_WITHOUT_ASKING in settings.json.
const FREE = "__WORK_WITHOUT_ASKING__" === "true" ? "Ordinary reads, creation, edits, searches, commands and model control are authorized within the user task. " : "";

const POLICY_TEXT = {
	ask: `Removal approval policy: ask. ${FREE && "Work across directories without asking. "}${FREE}` + "Ask before removing/deleting files, folders, records, resources, installed software or discarding existing work, including through scripts, APIs and browser actions. Detected removal commands pause for the user's approval before executing; for non-shell removals use the approved_removal tool, which asks the human before execution. Each removal command removes exactly one target: a single file, or a single folder with -Recurse; never bundle multiple paths, wildcards or multiple deletion statements in one command - split removals into separate one-target commands, and the gate rejects bundled commands before the approval prompt. Never hide a deletion in another tool, script, patch or command to avoid this approval. Ordinary edits that revise text are not file deletions. Subagents and teammates cannot remove anything, and they never ask the user: they end their work with a list of what they have left behind. That is yours to settle. When all the work is done, as your last step before the final message, go through these lists and ask for the removal of everything that the result does not need, one folder with -Recurse rather than its files one by one. Whatever stays, name it in the final message. When you give work to a subagent or teammate that will need scratch files, have it keep them in one folder of its own. If a removal is denied or cancelled, leave the target untouched and continue the remaining authorized work; never retry the denied action through another command or tool; report the denied step as skipped or blocked. Optional scratch-file cleanup must not block the assignment; when a before-tool guard rejects a combined command, none of that command executed, so inspect state before assuming any file was created.",
	never: "Removal approval policy: never (fail-closed). Removal/deletion operations are rejected without prompting: do not attempt to remove or delete files, folders, records, resources or installed software in any form, and do not hide a removal inside another tool, script, patch or command. Report any needed removal step as blocked and continue the remaining authorized work, leaving every target untouched.",
	off: "Removal approval policy: off - the removal gate is disabled for this session: removal commands run without prompting. The explicit approved_removal tool still asks the human when called. Be deliberate: verify each resolved absolute target path before deleting, one target per command, and never bundle multiple paths, wildcards or deletion statements.",
	judge: `Removal approval policy: judge. ${FREE}` + "The removal gate decides each detected single-target removal in PURE CODE (no model call): AUTO (no human needed) applies only to the run's own scratch - a target the task's recommend-cleanup list marks delete, or a target inside a scratch root (Temp dsh-* dirs, Temp\\opencode) that this run created - and NEVER to anything under a protected prefix (user data, repos, DSH/OpenCode state dirs) or with a protected extension (.db/.sql/.xlsx/.docx/.pdf, model files); that wall is absolute. Everything else is REVIEW: in an interactive session it escalates to the approval card; in an unattended run the target is LEFT UNTOUCHED and appended to the pending-review log (~\\.dsh\\removal-judge\\pending.jsonl), and the task completes without stalling - report those items in your final cleanup line. Subagents CANNOT delete anything (subagentPolicy: never): a subagent that creates or finds scratch leaves it and ends its findings with a left-behind list - one explicit path per item, NO globs, each item delete|keep|unsure - for the main agent to aggregate and route through judge. Bundled multi-target, wildcard and multi-statement removals are rejected before any verdict; each removal command removes exactly one target. Never hide a deletion in another tool, script, patch or command to avoid the gate. If a removal is denied or cancelled, leave the target untouched, never retry the denied action through another command or tool, and report the step as skipped or blocked. End the final message with the cleanup line: what was deleted (paths), what was kept and why (including pending-review items), and any live processes."
};

/** For subagents and teammates that may not remove anything. */
const SUBAGENT_TEXT = "Removal policy: you work for another agent, so you remove nothing, and the user is never asked about it. Work across directories without asking. Ordinary reads, creation, edits, searches, commands and model control are authorized within the user task. Whatever removes or deletes files, folders, records, resources or installed software, or discards existing work, is refused at once, also in scripts, APIs and browser actions. Never hide it in another tool, script, patch or command. Ordinary edits that revise text are not file deletions. You can always go on without a removal: to start afresh, take a new folder or a new file name, and keep scratch files together in one folder. When a before-tool guard refuses a combined command, none of that command was executed. End your last message to the agent that you work for (for a teammate, the message to its lead) with what you have left behind, so that it can clean up: one full path per line, without wildcards, each with delete, keep or unsure. Trials, test data and other scratch that the result does not need are delete. Add what your own subagents have listed. Leave the list out if there is nothing.";

/** The text for one agent. */
function policyText(policy, cfg, agent) {
	return ["ask", "judge"].includes(policy) && (cfg?.subagentPolicy ?? "never") === "never" && agentScopeHeader(agent?.session?.header) === "subagent" ? SUBAGENT_TEXT : POLICY_TEXT[policy];
}

// ── approval dispatch (the context.ask port) ─────────────────────────────────

/**
 * Run the `approval/request` waterfall for one removal decision, raced
 * against the call signal. Dispatches directly (not through
 * ApprovalService.request) so the removal gate keeps its own policy: the
 * session's general approval policy may be `never` (danger-full-access
 * deployments) while removals still ask — mirroring OpenCode's separate
 * `deletion` permission key. Answerers are the existing ones: the web GUI
 * approval card and the ACP machine channel.
 */
async function approvalDecision(ctx, exec, req) {
	return await withOwner(req, withFolder(exec.agent, exec.arguments, true), (request) => dispatchApproval(ctx, exec, request));
}

async function dispatchApproval(ctx, exec, req) {
	const outcome = ctx.waterfall(scopeTarget(exec.agent, exec.agent), "approval/request", req, () => Promise.resolve("unavailable"));
	const signal = exec.signal;
	if (signal === void 0) return outcome;
	return await new Promise((resolve) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			resolve("cancelled");
		};
		signal.addEventListener("abort", onAbort, { once: true });
		outcome.then(
			(o) => { signal.removeEventListener("abort", onAbort); resolve(o); },
			() => { signal.removeEventListener("abort", onAbort); resolve("unavailable"); }
		);
	});
}

function runPowerShellOnce(command, signal, cwd) {
	return new Promise((resolve, reject) => {
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, signal, ...cwd === undefined ? {} : { cwd } });
		let output = "";
		const append = (data) => { output = (output + data.toString()).slice(-24000); };
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		child.once("error", reject);
		child.once("close", (code) => resolve(`Exit code: ${code}\n${output}`));
	});
}

// ── plugin body ──────────────────────────────────────────────────────────────

const Config = z.object({
	/** ask: pause for the user's approval; never: reject without prompting; off: ungated;
	 *  judge: pure-code verdict - AUTO allows the run's own scratch with no human,
	 *  REVIEW escalates (interactive) or leaves + logs (unattended). */
	policy: z.union(["ask", "never", "off", "judge"]).default("ask"),
	/** judge: path prefixes (case-insensitive) that are never AUTO-deletable.
	 *  Extends the built-in code floor; config can add, never remove. */
	protectedPrefixes: z.array(z.string()).default([]),
	/** judge: extensions (leading dot, case-insensitive) that are never AUTO-deletable. */
	protectedExtensions: z.array(z.string()).default([]),
	/** judge: scratch-root prefixes; a target inside a root AND created this run
	 *  is AUTO-eligible (still subject to the protected wall). */
	scratchRoots: z.array(z.string()).default([]),
	/** ask, judge: what a removal in the session of a subagent or a teammate does.
	 *  'never' (default): it is refused at once and nobody is asked, approved_removal
	 *  is not among their tools, and they are told to list what they leave behind for
	 *  the main agent. 'ask': they ask like the main agent, in their own chat.
	 *  Subagents are NEVER AUTO - a subagent may not delete, even its own scratch. */
	subagentPolicy: z.union(["never", "ask"]).default("never"),
	/** judge: let a local model re-adjudicate REVIEW verdicts. Off by default;
	 *  currently a stub that never upgrades. Even when enabled, the caller
	 *  re-checks protected() before any AUTO - the protected wall holds. */
	llmUpgrade: z.boolean().default(false)
});

// ── judge: the protected wall (code floor + config extension) ──────────────
// The floor lives in code (machine-local) so the wall cannot be removed by a
// config mistake; the profile patch's lists add machine-specific entries and
// survive an npm update - only this code is machine-local.
const BUILTIN_PROTECTED_PREFIXES = [
	pathJoin(homedir(), "Documents"),
	pathJoin(homedir(), "Downloads"),
	pathJoin(homedir(), "Desktop"),
	pathJoin(homedir(), ".dsh"),
	pathJoin(homedir(), ".config", "opencode"),
	pathJoin(homedir(), ".local", "share", "opencode"),
	OWNER_LOCK
];
const BUILTIN_PROTECTED_EXTENSIONS = [
	".db", ".sqlite", ".sqlite3", ".sql",        // databases
	".xlsx", ".xls", ".docx", ".pdf",            // user documents
	".gguf", ".safetensors", ".onnx", ".ckpt"    // model files
];
// Audit / pending-review / recommended lists (per-run entries carry
// runId = session id; files live under JUDGE_LOG_DIR, derived in code -
// the LISTS stay in the profile patch, the log dir is plumbing).
const JUDGE_LOG_DIR = pathJoin(homedir(), ".dsh", "removal-judge");
const RECOMMENDED_STALE_MS = 24 * 3600_000;      // ignore a recommended list older than this
const CLOCK_SKEW_MS = 5 * 60_000;                // absorb boot/clock ordering for createdThisRun

const name = "removal-approvals";
const inject = ["tools", "systemPrompt"];

function apply(ctx, config = {}) {
	const policy = config.policy ?? "ask";

	// owner-lock: DSH's own questions, such as writing outside the project folder, pass through here as well.
	ctx.inject(["approval"], (scope) => {
		const service = scope.approval, ask = service.request;
		const callOf = (req) => { const events = req.agent?.session?.snapshotEvents?.() ?? []; for (let i = events.length - 1; i >= 0; i -= 1) if (events[i].type === "tool/call" && events[i].data.callId === req.callId) { try { return withFolder(req.agent, JSON.parse(events[i].data.arguments), false); } catch { return String(events[i].data.arguments); } } return req.reason ?? req.toolName; };
		service.request = async function (req) { const outcome = await withOwner(req, callOf(req), (request) => ask.call(service, request)); return outcome === "unproven" ? "rejected" : outcome; };
		scope.effect(() => () => { service.request = ask; });
	});

	// The model-facing policy text, ordered just after the approval-policy
	// snapshot (APPROVAL_POLICY is order 115).
	ctx.inject(["systemPrompt"], (scope) => {
		scope.systemPrompt.context({
			name: "removal:policy",
			order: 116,
			text: (assembly) => policyText(policy, config, assembly?.agent)
		});
	});

	// The guard: every detected removal routes through the approval channel
	// before dispatch (the OpenCode tool.execute.before port).
	ctx.on("tools/pre-execute", async (exec, next) => {
		if (policy === "off" || !detectsRemoval(exec.name, exec.arguments)) return next();
		if (policy === "never") {
			return {
				kind: "deny",
				reason: denialText(exec.name, "the removal-approval policy is 'never': removals are rejected without prompting. The target was not touched.")
			};
		}
		if (policy === "judge") {
			return judgeGate(ctx, exec, config, undefined);
		}
		if (await leavesRemovals(exec, config)) return { kind: "deny", reason: SUBAGENT_DENIAL };
		const command = shellCommandOf(exec);
		if (command !== undefined) {
			const violation = removalViolation(command);
			if (violation !== null) {
				return {
					kind: "deny",
					reason: `${violation} The target was not touched. Split the removals into separate one-target commands, one per target.`
				};
			}
		}
		const req = {
			agent: exec.agent,
			toolName: exec.name,
			...exec.callId !== void 0 ? { callId: exec.callId } : {},
			reason: askReason(exec),
			signal: exec.signal
		};
		const outcome = await approvalDecision(ctx, exec, req);
		switch (outcome) {
			case "allowed-once":
				return { kind: "allow" };
			case "unproven":
				return { kind: "deny", reason: denialText(exec.name, "It was allowed, but nobody confirmed that with Face ID or the password, so it does not count. The target was not touched.") };
			case "rejected":
				return { kind: "deny", reason: denialText(exec.name, "the user rejected this removal. The target was not touched.") };
			case "cancelled":
				return { kind: "deny", reason: denialText(exec.name, "the removal approval was cancelled. The target was not touched.") };
			default:
				return {
					kind: "deny",
					reason: `tool "${exec.name}" performs a removal that requires approval, but no approval channel is available, so the request fails closed. The target was not touched. Do not attempt an unapproved alternative removal; report the step as blocked and continue the remaining authorized work.`
				};
		}
	});

	// The explicit tool (the approved_removal port): validates the
	// single-target rule, asks the human, then executes that exact
	// PowerShell command once. For non-shell removals and explicit opt-in;
	// shell deletions are already gated by the pre-execute guard above, so
	// the guard skips this tool (no double ask).
	ctx.tools.register(defineTool({
		name: "approved_removal",
		description: "Request human approval for a removal/deletion, then execute that exact PowerShell command once. Use it for non-shell removals (records, resources, installed software, API deletions) and for explicit one-target deletions. Remove exactly one target per command: a single file, or a single folder with -Recurse. Bundled multi-target, wildcard and multi-statement commands are rejected before the approval prompt - split them into separate one-target calls. Ordinary work needs no approval.",
		parameters: {
			command: {
				type: "string",
				required: true,
				description: "The exact PowerShell command that performs the removal (one target)."
			},
			reason: {
				type: "string",
				required: true,
				description: "One short sentence for the human approval card explaining why this removal is needed."
			}
		},
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{ type: "text", text: String(value) }]
		},
		async execute(args, exec) {
			if (await leavesRemovals(exec, config)) throw new Error(SUBAGENT_DENIAL);
			const violation = removalViolation(args.command) ?? hiddenCharacters(args.reason);
			if (violation !== null) throw new Error(violation);
			if (policy === "never") {
				throw new Error("The removal-approval policy is 'never': this removal is rejected without prompting. The target was not touched. Do not retry through another command or tool; report the step as blocked and continue the remaining authorized work.");
			}
			if (policy === "judge") {
				// judge: AUTO (no human prompt) only when the command names a
				// single target the pure verdict cleared (recommend list or
				// fresh scratch, never protected); an unnameable target - or
				// any REVIEW case - goes through the same escalate-or-leave
				// flow as the pre-execute gate (shared judgeGate core).
				const outcome = await judgeGate(ctx, exec, config, () => runPowerShellOnce(args.command, exec.signal, folderOf(exec.agent, exec.arguments)));
				if (outcome?.kind === "deny") throw new Error(outcome.reason); // a tool answers with text, not with a verdict
				return outcome;
			}
			const req = {
				agent: exec.agent,
				toolName: "approved_removal",
				...exec.callId !== void 0 ? { callId: exec.callId } : {},
				reason: `Removal approval (approved_removal): the command below removes data (one target). Why: ${args.reason}\n${args.command}`,
				signal: exec.signal
			};
			const outcome = await approvalDecision(ctx, exec, req);
			switch (outcome) {
				case "allowed-once":
					return await runPowerShellOnce(args.command, exec.signal, folderOf(exec.agent, exec.arguments));
				case "unproven":
					throw new Error(denialText("approved_removal", "It was allowed, but nobody confirmed that with Face ID or the password, so it does not count. The target was not touched."));
				case "rejected":
					throw new Error(denialText("approved_removal", "the user rejected this removal. The target was not touched."));
				case "cancelled":
					throw new Error(denialText("approved_removal", "the removal approval was cancelled. The target was not touched."));
				default:
					throw new Error("This removal requires approval, but no approval channel is available, so the request fails closed. The target was not touched. Do not attempt an unapproved alternative removal; report the step as blocked and continue the remaining authorized work.");
			}
		}
	}));

	// What they may not use is not among their tools. The refusals above hold in any case.
	if ((config.subagentPolicy ?? "never") === "never") ctx.inject(["agents"], (scope) => {
		const hidden = new Map();
		const hide = (agent) => {
			if (hidden.has(agent) || agentScopeHeader(agent.session?.header) !== "subagent") return;
			try { hidden.set(agent, agent.ctx.tools.restrict({ deny: ["approved_removal"] })); } catch (error) { ctx.logger?.warn?.(`removal-approvals: approved_removal stays visible to ${agent.id}: ${error}`); }
		};
		for (const agent of scope.agents.list()) hide(agent);
		scope.on("agent/created", ({ agent }) => { hide(agent); });
		scope.on("agent/disposed", ({ agent }) => { hidden.delete(agent); });
		scope.effect(() => () => { for (const show of hidden.values()) show(); hidden.clear(); });
	});
}

export { Config, apply, inject, name };
// Test-facing exports (pure logic, shared with the node test harness):
export {
	detectsRemoval, removalViolation, statements, countTargets,
	judgeDecision, confirmAuto, realPath, isProtected, inPrefix, createdThisRun,
	extractTarget, deletionTarget, agentScopeHeader, parseRecommendedList,
	readRecommendedList, policyText
};
