/**
 * A small evaluator for ArborCTL's macros, for the checks in dist/.
 *
 * It runs RRF meta-commands (if / elif / else / while, var, global, set, echo, abort,
 * M99) and the few G/M-codes the drivers use. Modbus goes to ctx.dev:
 *   M2601 -> ctx.dev.read(address, function) per register (undefined = no reply)
 *   M2600 / M260.1 -> ctx.dev.write(address, value, function)
 *   M2604 -> ctx.dev.frame(bytes) (Huanyang; undefined = no reply)
 * With ctx.dev.silent the VFD answers nothing: reads give null, and ctx.log gets RRF's
 * error for each unanswered write or frame (M2600 tries arborMaxRetries times). RRF
 * prints nothing for an unanswered read into a variable (3.6.4 and 3.7.1).
 * M98 runs the macro (arborctl/... from macro/private/, the rest from sys/), except
 * delay-for-command.g. M5, M25 and M112 go to ctx.log (M112 aborts).
 *
 * ctx: { om: object model (spindles, state, limits, job), v, p, g, log: [], dev }.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- lines

/** Code part of a line: the text before a ';' that isn't inside a string. */
function stripComment(raw) {
	let inStr = false;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (c === '"') inStr = !inStr;
		else if (c === ";" && !inStr) return raw.slice(0, i);
	}
	return raw;
}

function codeLines(text) {
	const out = [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const code = stripComment(raw).replace(/\s+$/, "");
		if (!code.trim()) return;
		out.push({ n: i + 1, indent: code.length - code.trimStart().length, code: code.trim() });
	});
	return out;
}

const fileCache = new Map();
export function macro(rel) {
	if (!fileCache.has(rel)) fileCache.set(rel, codeLines(readFileSync(join(ROOT, rel), "utf8")));
	return fileCache.get(rel);
}

// ---------------------------------------------------------------- evaluator

export class Return { }
export class Abort { constructor(msg) { this.msg = msg; } }

/** True if s has a comma outside (), [], {}. Strings are placeholders by now. */
function hasTopLevelComma(s) {
	let depth = 0;
	for (const c of s) {
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth--;
		else if (c === "," && depth === 0) return true;
	}
	return false;
}

/** The text inside a leading { and its matching }, if they wrap the whole of s. */
function unwrapBraces(s) {
	if (!s.startsWith("{")) return null;
	let depth = 0;
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "{") depth++;
		else if (s[i] === "}") {
			depth--;
			if (depth === 0) return i === s.length - 1 ? s.slice(1, -1) : null;
		}
	}
	return null;
}

const ROOTS = { var: "v", global: "g", param: "p", iterations: "it", state: "om.state", limits: "om.limits", job: "om.job", spindles: "om.spindles", result: "om.result" };
const NO_REPLY = "Error: no or bad response from Modbus device";

/** RRF expression -> JS. */
function toJs(expr) {
	const lits = [];
	let s = expr.trim().replace(/"((?:[^"]|"")*)"/g, (_, body) => {
		lits.push(JSON.stringify(body.replace(/""/g, '"').replace(/''/g, "'")));
		return `\u0000${lits.length - 1}\u0000`;
	});
	const inner = unwrapBraces(s);
	if (inner !== null) s = hasTopLevelComma(inner) ? `{${inner}}` : inner;
	s = s
		.replace(/\{/g, "[").replace(/\}/g, "]")
		.replace(/exists\(\s*global\.(\w+)\s*\)/g, '("$1" in g)')
		.replace(/exists\(\s*param\.(\w+)\s*\)/g, '("$1" in p)')
		.replace(/#(var|global)\.(\w+)((?:\[[^\]]+\])*)/g, (_, r, n, idx) => `${ROOTS[r]}.${n}${idx.replace(/\bparam\b/g, "p")}.length`)
		.replace(/(?<![\w.])(var|global|param|iterations|state|limits|job|spindles|result)\b/g, (_, r) => ROOTS[r])
		.replace(/\b(floor|ceil|abs|min|max|sqrt)\(/g, "Math.$1(")
		.replace(/\bmod\(/g, "mod(")
		.replace(/\bvector\(/g, "vec(")
		.replace(/\^/g, "+")
		.replace(/\u0000(\d+)\u0000/g, (_, i) => lits[Number(i)]);
	if (/\bexists\(|\bfileexists\(/.test(s)) throw new Error(`unmodelled expression: ${expr}`);
	return s;
}

const mod = (a, b) => a % b;
const vec = (n, x) => Array.from({ length: n }, () => structuredClone(x));

export function evaluate(expr, ctx, it) {
	// eslint-disable-next-line no-new-func
	return new Function("om", "v", "g", "p", "it", "Math", "mod", "vec", `return (${toJs(expr)});`)(ctx.om, ctx.v, ctx.g, ctx.p, it, Math, mod, vec);
}

/** G/M-code parameters: letter followed by {expr}, "string" or a number. */
function params(code, ctx, it) {
	const out = {};
	const re = /\s([A-Z])(\{(?:[^{}]|\{[^{}]*\})*\}|"(?:[^"]|"")*"|[-\d.]+)/g;
	let m;
	while ((m = re.exec(code))) {
		const val = m[2];
		out[m[1]] = val.startsWith("{") ? evaluate(val, ctx, it)
			: val.startsWith('"') ? val.slice(1, -1).replace(/''/g, "'") : Number(val);
	}
	return out;
}

function blockEnd(lines, i) {
	let j = i + 1;
	while (j < lines.length && lines[j].indent > lines[i].indent) j++;
	return j;
}

/** `set` target: var.x, global.x, either with [index] parts. */
function assign(target, value, ctx, it) {
	const m = target.match(/^(var|global)\.(\w+)((?:\[[^\]]+\])*)$/);
	if (!m) throw new Error(`unmodelled set target: ${target}`);
	const scope = m[1] === "var" ? ctx.v : ctx.g;
	const idx = [...m[3].matchAll(/\[([^\]]+)\]/g)].map((x) => evaluate(x[1], ctx, it));
	if (!idx.length) { scope[m[2]] = value; return; }
	let obj = scope[m[2]];
	for (const i of idx.slice(0, -1)) obj = obj[i];
	obj[idx[idx.length - 1]] = value;
}

/** Path of an M98 macro: arborctl/... is in macro/private/, the rest in sys/. */
function macroPath(p) {
	return p.startsWith("arborctl/") ? `macro/private/${p.slice("arborctl/".length)}` : `sys/${p}`;
}

function command(code, ctx, it) {
	const word = code.split(/\s/)[0];
	const p = params(code, ctx, it);
	const dev = ctx.dev;
	switch (word) {
		case "M98": {
			if (p.P === "arborctl/delay-for-command.g") return;
			const { P, ...rest } = p;
			call(macroPath(P), rest, ctx);
			return;
		}
		case "M2601": { // read B registers from R, function F (3 holding, 4 input)
			const regs = [];
			for (let i = 0; i < p.B; i++) regs.push(dev.read(p.R + i, p.F ?? 3));
			ctx.g.arborRetVal = dev.silent || regs.some((r) => r === undefined) ? null : regs;
			return;
		}
		case "M2604": { // Huanyang frame
			const reply = dev.frame(p.B);
			ctx.g.arborRetVal = dev.silent ? null : reply ?? null;
			if (ctx.g.arborRetVal === null) ctx.log.push(NO_REPLY);
			return;
		}
		case "M2600": // write registers from R (F6)
		case "M260.1": // write without a read-back check: F5 coil, F6 register
			p.B.forEach((val, i) => dev.write(p.R + i, val, p.F ?? 6));
			ctx.log.push(`write ${p.R}=${p.B.join(",")}`);
			ctx.om.result = dev.silent ? 2 : 0;
			if (dev.silent) for (let i = 0; i < (word === "M2600" ? ctx.g.arborMaxRetries : 1); i++) ctx.log.push(NO_REPLY);
			if (word === "M2600") ctx.g.arborRetVal = dev.silent ? null : p.B;
			return;
		case "M5": ctx.om.spindles[0].state = "stopped"; ctx.log.push("M5"); return;
		case "M25": ctx.log.push("M25"); return;
		case "M112": ctx.log.push("M112"); throw new Abort("M112");
		case "G4": case "M575": return;
		default: throw new Error(`unmodelled command: ${code}`);
	}
}

function run(lines, from, to, ctx, it) {
	let i = from;
	let taken = false; // an if/elif in this chain ran
	while (i < to) {
		const { code } = lines[i];
		const end = blockEnd(lines, i);
		let m;
		if ((m = code.match(/^if\s+(.*)$/))) {
			taken = !!evaluate(m[1], ctx, it);
			if (taken) { const r = run(lines, i + 1, end, ctx, it); if (r) return r; }
		} else if ((m = code.match(/^elif\s+(.*)$/))) {
			if (!taken && evaluate(m[1], ctx, it)) { taken = true; const r = run(lines, i + 1, end, ctx, it); if (r) return r; }
		} else if (code === "else") {
			if (!taken) { const r = run(lines, i + 1, end, ctx, it); if (r) return r; }
		} else if ((m = code.match(/^while\s+(.*)$/))) {
			for (let n = 0; evaluate(m[1], ctx, n); n++) {
				if (n > 1000) throw new Error(`runaway loop at line ${lines[i].n}`);
				if (run(lines, i + 1, end, ctx, n) === "break") break;
			}
		} else if (code === "continue" || code === "break") {
			return code;
		} else if ((m = code.match(/^var\s+(\w+)\s*=\s*(.*)$/))) {
			ctx.v[m[1]] = structuredClone(evaluate(m[2], ctx, it));
		} else if ((m = code.match(/^global\s+(\w+)\s*=\s*(.*)$/))) {
			ctx.g[m[1]] = structuredClone(evaluate(m[2], ctx, it));
		} else if ((m = code.match(/^set\s+(\S+)\s*=\s*(.*)$/))) {
			assign(m[1], structuredClone(evaluate(m[2], ctx, it)), ctx, it);
		} else if ((m = code.match(/^echo\s+(.*)$/))) {
			ctx.log.push(`echo: ${evaluate(m[1], ctx, it)}`);
		} else if ((m = code.match(/^abort\s+(.*)$/))) {
			throw new Abort(evaluate(m[1], ctx, it));
		} else if (code === "M99") {
			throw new Return();
		} else {
			command(code, ctx, it);
		}
		if (!/^(if|elif|else)\b/.test(code)) taken = false;
		i = end;
	}
	return null;
}

/** Run a macro with its own variables and parameters; M99 returns from it. */
export function call(rel, p, ctx) {
	const outer = { v: ctx.v, p: ctx.p };
	ctx.v = {};
	ctx.p = p;
	try {
		const lines = macro(rel);
		run(lines, 0, lines.length, ctx, 0);
	} catch (e) {
		if (!(e instanceof Return)) throw e;
	} finally {
		ctx.v = outer.v;
		ctx.p = outer.p;
	}
}
