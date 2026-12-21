#!/usr/bin/env node
/**
 * Shihlin SL3 driver and the shared spindle control, run against a simulated SL3.
 *
 * A user's SL3 under nxt (#28 to #31) showed:
 *   - OPT (communication alarm) a second or so after the spindle started: Apply set
 *     07-09, the communication timeout, to 1.0 s, and ArborCTL polled less often.
 *   - 240 Hz / 14400 RPM for a spindle at 400 Hz / 24000 RPM: with 00-08 (speed
 *     display) set, the frequency registers are in speed units (00-08 / 60 per Hz),
 *     and the driver read the output frequency back as 0.01 Hz.
 *   - "Spindle 0 became unstable!" on every daemon pass after a VFD alarm, until M999.
 *   - Load % near 0: the motor power, already in W, was multiplied by 1000 again.
 *
 * So:
 *   - settings.g writes 65535 to 07-09: 99999, no timeout check (the SL3 manual: "the
 *     write-in or read-out of 99999 will be replaced by HFFFF").
 *   - control.g sends and reads the frequency in the same units: 00-08 / 60 per Hz when
 *     00-08 is set, 0.01 Hz when it's 0 (the manual: "two decimal points when 00-08=0").
 *   - control.g reports an alarm (status b7) as an alarm with its code, once.
 *   - control-spindle.g reports a VFD error, and pauses the job for it, once per error.
 *   - Load % is the output power over the motor's power, both in W.
 *
 * The macros run through a small evaluator. M2601 / M2600 read and write the
 * simulated SL3's registers.
 *
 * Usage (from repo root): node dist/check-shihlin-sl3.mjs
 * Exit 0 = pass, 1 = violations.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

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
function macro(rel) {
	if (!fileCache.has(rel)) fileCache.set(rel, codeLines(readFileSync(join(ROOT, rel), "utf8")));
	return fileCache.get(rel);
}

// ---------------------------------------------------------------- evaluator

class Return { }
class Abort { constructor(msg) { this.msg = msg; } }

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

const ROOTS = { var: "v", global: "g", param: "p", iterations: "it", state: "om.state", limits: "om.limits", job: "om.job", spindles: "om.spindles" };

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
		.replace(/#(var|global)\.(\w+)/g, (_, r, n) => `${ROOTS[r]}.${n}.length`)
		.replace(/(?<![\w.])(var|global|param|iterations|state|limits|job|spindles)\b/g, (_, r) => ROOTS[r])
		.replace(/\b(floor|ceil|abs|min|max)\(/g, "Math.$1(")
		.replace(/\bmod\(/g, "mod(")
		.replace(/\bvector\(/g, "vec(")
		.replace(/\^/g, "+")
		.replace(/\u0000(\d+)\u0000/g, (_, i) => lits[Number(i)]);
	if (/\bexists\(|\bfileexists\(/.test(s)) throw new Error(`unmodelled expression: ${expr}`);
	return s;
}

const mod = (a, b) => a % b;
const vec = (n, x) => Array.from({ length: n }, () => structuredClone(x));

function evaluate(expr, ctx, it) {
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
		case "M2601": {
			const regs = [];
			for (let i = 0; i < p.B; i++) regs.push(dev.read(p.R + i));
			ctx.g.arborRetVal = regs.some((r) => r === undefined) ? null : regs;
			return;
		}
		case "M2600":
			p.B.forEach((val, i) => dev.write(p.R + i, val));
			ctx.log.push(`write ${p.R}=${p.B.join(",")}`);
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
function call(rel, p, ctx) {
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

// ---------------------------------------------------------------- simulated SL3

const MOTOR = 10501; // 05-01 .. 05-06: power (kW x 100), poles, V, Hz x 100, A x 100, RPM / 10
const LIMITS = 10100; // 01-00, 01-01: max, min frequency (0.01 Hz)
const SPEED_DISPLAY = 10008; // 00-08: speed at 60 Hz (0 = show frequency)
const STATUS = 4097; // H1001 .. H1007: status, set frequency, output frequency, A, V, -, alarm codes
const POWER = 4123; // H101B: output power

/** An SL3 for a 1.5 kW, 2-pole, 400 Hz, 24000 RPM spindle. */
function sl3({ speedDisplay }) {
	const regs = new Map();
	const set = (addr, vals) => vals.forEach((v, i) => regs.set(addr + i, v));
	set(MOTOR, [150, 2, 220, 40000, 800, 2400]);
	set(LIMITS, [40000, 0]);
	set(SPEED_DISPLAY, [speedDisplay]);
	set(POWER, [13]);
	const writes = [];
	return {
		writes,
		/** Status, set frequency and output frequency (registers' own units), alarm code. */
		state(status, setFreq, outFreq, alarm = 0) { set(STATUS, [status, setFreq, outFreq, 50, 22000, 0, alarm]); },
		read: (addr) => regs.get(addr),
		write(addr, val) {
			writes.push([addr, val]);
			if (addr !== STATUS) regs.set(addr, val); // H1001 written is the run command, read is the status
		},
	};
}

function machine(speedDisplay) {
	const ctx = {
		om: {
			limits: { spindles: 1 },
			spindles: [{ state: "stopped", active: 0, current: 0 }],
			state: { upTime: 1000, thisInput: 11, status: "idle" },
			job: { file: { fileName: null } },
		},
		v: {}, p: {}, g: {}, log: [], dev: sl3({ speedDisplay }),
	};
	call("sys/arborctl-vars.g", {}, ctx);
	Object.assign(ctx.g, { arborctlLdd: true });
	ctx.g.arborVFDConfig[0] = [0, 2, 1]; // Shihlin SL3, channel 2, address 1
	ctx.g.arborVFDCommReady[0] = true;
	ctx.g.arborMotorSpec[0] = [1.5, 2, 220, 400, 8, 24000];
	return ctx;
}

function spindle(ctx, state, rpm) {
	Object.assign(ctx.om.spindles[0], { state, active: rpm, current: rpm });
}

/** One daemon pass for spindle 0. */
function pass(ctx) {
	ctx.om.state.upTime += 2;
	try {
		call("macro/private/control-spindle.g", { S: 0 }, ctx);
		return null;
	} catch (e) {
		if (e instanceof Abort) return e.msg;
		throw e;
	}
}

function check(name, fn) {
	try { fn(); } catch (e) { failures.push(`${name}: the check can't run the macros: ${e.message}`); }
}

const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 0.01;
const count = (log, re) => log.filter((l) => re.test(l)).length;

// ---------------------------------------------------------------- #28: no communication timeout

check("Apply settings", () => {
	const ctx = machine(3600);
	call("macro/private/shihlin-sl3/settings.g", { W: 1.5, U: 2, V: 220, F: 400, I: 8, R: 24000, T: 0, E: 400, J: 2.5, K: 2.5 }, ctx);
	const written = new Map();
	for (const [start, vals] of ctx.g.sl3ConfigParams) vals.forEach((v, i) => written.set(start + i, v));
	if (written.get(10709) !== 65535) {
		failures.push(`settings.g: 07-09 (communication timeout) must be 65535 (99999, no timeout check), got ${written.get(10709)}`);
	}
});

// ---------------------------------------------------------------- #29 / #31: frequency units, load

check("00-08 = 3600, at 24000 RPM", () => {
	const ctx = machine(3600);
	ctx.dev.state(11, 24000, 24000); // running, forward, at speed: 400 Hz in speed units
	spindle(ctx, "forward", 24000);
	pass(ctx);
	const st = ctx.g.arborVFDStatus[0];
	const freqWrites = ctx.dev.writes.filter(([a]) => a === STATUS + 1);
	if (freqWrites.some(([, v]) => v !== 24000)) failures.push(`00-08 = 3600: 24000 RPM must be sent as 24000 (400 Hz in speed units), got ${freqWrites.map(([, v]) => v)}`);
	if (!near(st?.[2], 400)) failures.push(`00-08 = 3600: output 24000 must read as 400 Hz, got ${st?.[2]}`);
	if (!near(st?.[3], 24000)) failures.push(`00-08 = 3600: output 24000 must read as 24000 RPM, got ${st?.[3]}`);
	const load = ctx.g.arborVFDPower[0];
	if (!near(load?.[0], 130)) failures.push(`power must read as 130 W, got ${load?.[0]}`);
	if (!near(load?.[1], (130 / 1125) * 100)) failures.push(`Load % must be 130 W of the motor's 1125 W (11.56 %), got ${load?.[1]}`);
});

check("00-08 = 3600, start at 12000 RPM", () => {
	const ctx = machine(3600);
	ctx.dev.state(0, 0, 0);
	spindle(ctx, "forward", 12000);
	pass(ctx);
	if (!ctx.dev.writes.some(([a, v]) => a === STATUS + 1 && v === 12000)) failures.push(`00-08 = 3600: 12000 RPM must be sent as 12000 (200 Hz), got ${JSON.stringify(ctx.dev.writes)}`);
	if (!ctx.dev.writes.some(([a, v]) => a === STATUS && v === 2)) failures.push("00-08 = 3600: the spindle must be started forward (H1001 = 2)");
});

check("00-08 = 0, start and run at 24000 RPM", () => {
	const ctx = machine(0);
	ctx.dev.state(0, 0, 0);
	spindle(ctx, "forward", 24000);
	pass(ctx);
	if (!ctx.dev.writes.some(([a, v]) => a === STATUS + 1 && v === 40000)) failures.push(`00-08 = 0: 24000 RPM must be sent as 40000 (400.00 Hz), got ${JSON.stringify(ctx.dev.writes)}`);
	ctx.dev.state(11, 40000, 40000);
	pass(ctx);
	const st = ctx.g.arborVFDStatus[0];
	if (!near(st?.[2], 400)) failures.push(`00-08 = 0: output 40000 must read as 400 Hz, got ${st?.[2]}`);
	if (!near(st?.[3], 24000)) failures.push(`00-08 = 0: output 40000 must read as 24000 RPM, got ${st?.[3]}`);
});

// ---------------------------------------------------------------- #30: an alarm is reported once

check("VFD alarm", () => {
	const ctx = machine(3600);
	ctx.dev.state(11, 24000, 24000);
	spindle(ctx, "forward", 24000);
	Object.assign(ctx.om, { job: { file: { fileName: "0:/gcodes/job.gcode" } } });
	ctx.om.state.status = "processing";
	pass(ctx); // running at speed
	ctx.dev.state(128, 24000, 0, 160); // alarm OPT (160): the VFD stopped itself
	for (let i = 0; i < 3; i++) pass(ctx);
	const unstable = count(ctx.log, /became unstable/);
	const pauses = count(ctx.log, /^M25$/);
	const alarms = ctx.log.filter((l) => /^echo:.*alarm/i.test(l));
	if (unstable !== 1) failures.push(`VFD alarm over 3 passes: "became unstable" must be reported once, got ${unstable}`);
	if (pauses !== 1) failures.push(`VFD alarm over 3 passes: the job must be paused once, got ${pauses}`);
	if (alarms.length !== 1 || !/\b160\b/.test(alarms[0] ?? "")) failures.push(`VFD alarm over 3 passes: the alarm and its code (160) must be reported once, got ${JSON.stringify(alarms)}`);
	if (count(ctx.log, /emergency stop/i)) failures.push("VFD alarm: status b7 is an alarm, not an emergency stop");

	// Cleared at the VFD, then a new alarm while running: reported again. b7 with b5
	// (parameters reset end) set too: the alarm is b7, whatever else is set.
	ctx.dev.state(0, 24000, 0);
	pass(ctx);
	ctx.dev.state(11, 24000, 24000);
	pass(ctx);
	ctx.dev.state(128 + 32, 24000, 0, 160);
	pass(ctx);
	const again = count(ctx.log, /became unstable/);
	if (again !== 2) failures.push(`a second alarm after the first was cleared must be reported again ("became unstable" twice in all), got ${again}`);
});

check("error flag global", () => {
	const ctx = machine(3600);
	if (!Array.isArray(ctx.g.arborErrorReported) || ctx.g.arborErrorReported.length !== 1) {
		failures.push("arborctl-vars.g must declare arborErrorReported, one entry per spindle");
	}
	// A board that loaded an older arborctl-vars.g (no restart since the update).
	delete ctx.g.arborErrorReported;
	ctx.dev.state(11, 24000, 24000);
	spindle(ctx, "forward", 24000);
	pass(ctx);
	ctx.dev.state(128, 24000, 0, 160);
	for (let i = 0; i < 3; i++) pass(ctx);
	const unstable = count(ctx.log, /became unstable/);
	if (unstable !== 1) failures.push(`without arborErrorReported from arborctl-vars.g, an alarm must still be reported once, got ${unstable}`);
});

if (failures.length) {
	console.error("check-shihlin-sl3: FAIL");
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log("check-shihlin-sl3: ok (SL3 timeout off, frequency units, alarm reported once, load %)");
