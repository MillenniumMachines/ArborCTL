#!/usr/bin/env node
/**
 * An M5 right after an M3 stops the VFD (#33): H100 and Shihlin SL3 drivers.
 *
 * With RRF's spindle off, both drivers skip the poll when the last reading had the
 * VFD stopped, to keep the RS485 bus quiet. The pass that sends the run command keeps
 * the reading it took before sending it (a VFD that doesn't start mustn't look
 * running, #24). So an M5 before the next pass left the VFD running, with RRF and
 * ArborCTL both showing it stopped, and another M5 didn't stop it.
 *
 * Checks, for each driver, against a simulated VFD:
 *   - M5 in the pass after the run command (M3 or M4): stop is sent, whether the VFD
 *     shows output by then or not yet.
 *   - The driver reads the VFD again after that stop and sends stop again if it is
 *     still running (a lost stop), and goes quiet once a reading shows it stopped.
 *   - A VFD that doesn't start isn't reported running (#24 still holds).
 *   - A normal stop: stop each pass while it slows down, then quiet.
 *   - arborctl-vars.g declares arborVFDRunSent, and the drivers work on a board that
 *     loaded an older arborctl-vars.g (no restart since the update).
 *
 * Usage (from repo root): node dist/check-stop-after-run.mjs
 * Exit 0 = pass, 1 = violations.
 */
import { H100, SL3, h100, pass, sl3, spindle, vfdMachine } from "./sim-vfd.mjs";

const failures = [];

const DRIVERS = [
	{
		name: "H100",
		make: () => vfdMachine(h100(), 5),
		isRun: ([fn, addr]) => fn === 5 && (addr === H100.FORWARD || addr === H100.REVERSE),
		isStop: ([fn, addr]) => fn === 5 && addr === H100.STOP,
		running: (dev) => dev.output(2000), // 200.0 Hz
		runningReverse: (dev) => dev.output(2000),
		noOutput: (dev) => dev.output(0), // stopped, or run accepted and no output yet
	},
	{
		name: "Shihlin SL3",
		make: () => vfdMachine(sl3({ speedDisplay: 0 }), 0),
		isRun: ([addr, val]) => addr === SL3.STATUS && (val === 2 || val === 4),
		isStop: ([addr, val]) => addr === SL3.STATUS && val === 0,
		running: (dev) => dev.state(11, 20000, 20000), // running, forward, at speed: 200.00 Hz
		runningReverse: (dev) => dev.state(13, 20000, 20000), // running, reverse, at speed
		noOutput: (dev) => dev.state(0, 20000, 0),
	},
];

function check(name, fn) {
	try { fn(); } catch (e) { failures.push(`${name}: the check can't run the macros: ${e.message}`); }
}

/** Writes and reads of one pass. */
function step(ctx) {
	const w0 = ctx.dev.writes.length;
	const r0 = ctx.dev.reads.length;
	const err = pass(ctx);
	if (err) throw new Error(`aborted: ${err}`);
	return { writes: ctx.dev.writes.slice(w0), reads: ctx.dev.reads.length - r0 };
}

/** A machine idle with the VFD read as stopped, then one pass with M3 (M4) S12000. */
function started(d, vfdStartsBy, dir = "forward") {
	const ctx = d.make();
	d.noOutput(ctx.dev);
	step(ctx); // idle: the H100 reads once after boot (not known to be stopped)
	spindle(ctx, dir, 12000);
	const s = step(ctx);
	if (!s.writes.some(d.isRun)) throw new Error("M3: no run command sent");
	vfdStartsBy(ctx.dev);
	spindle(ctx, "stopped", 0); // M5 before the next pass
	return ctx;
}

const running = (ctx) => ctx.g.arborVFDStatus[0]?.[0];

for (const d of DRIVERS) {
	for (const [cmd, dir, vfdStartsBy, when] of [
		["M3", "forward", d.running, "shows output"],
		["M3", "forward", d.noOutput, "shows no output yet"],
		["M4", "reverse", d.runningReverse, "shows output"],
		["M4", "reverse", d.noOutput, "shows no output yet"],
	]) {
		check(`${d.name}: M5 after ${cmd}, VFD ${when}`, () => {
			const ctx = started(d, vfdStartsBy, dir);
			const s = step(ctx);
			if (!s.writes.some(d.isStop)) failures.push(`${d.name}: M5 in the pass after the ${cmd} run command, VFD ${when}: stop must be sent, got writes ${JSON.stringify(s.writes)}`);
		});
	}

	check(`${d.name}: lost stop`, () => {
		const ctx = started(d, d.running);
		step(ctx); // stop sent; the VFD doesn't act on it
		const s = step(ctx);
		if (!s.reads) failures.push(`${d.name}: after the stop that followed a run command, the next pass must read the VFD`);
		if (!s.writes.some(d.isStop)) failures.push(`${d.name}: a VFD still running after the stop must be sent stop again, got writes ${JSON.stringify(s.writes)}`);
		if (running(ctx) !== true) failures.push(`${d.name}: a VFD still running after the stop must be reported running, got ${JSON.stringify(ctx.g.arborVFDStatus[0])}`);
	});

	check(`${d.name}: stop after run, then quiet`, () => {
		const ctx = started(d, d.noOutput);
		step(ctx); // stop sent
		const confirm = step(ctx);
		if (!confirm.reads) failures.push(`${d.name}: after the stop that followed a run command, the next pass must read the VFD`);
		if (running(ctx) !== false) failures.push(`${d.name}: a reading of the VFD stopped after the stop must report it stopped, got ${JSON.stringify(ctx.g.arborVFDStatus[0])}`);
		const idle = step(ctx);
		if (idle.reads || idle.writes.length) failures.push(`${d.name}: once read as stopped with RRF's spindle off, a pass must not use the bus, got ${idle.reads} reads, writes ${JSON.stringify(idle.writes)}`);
	});

	check(`${d.name}: VFD doesn't start`, () => {
		const ctx = d.make();
		d.noOutput(ctx.dev);
		step(ctx);
		spindle(ctx, "forward", 12000);
		for (let i = 0; i < 3; i++) {
			step(ctx);
			if (running(ctx) !== false) failures.push(`${d.name}: a VFD that doesn't start must not be reported running (pass ${i + 1} after M3), got ${JSON.stringify(ctx.g.arborVFDStatus[0])}`);
		}
	});

	check(`${d.name}: normal stop`, () => {
		const ctx = d.make();
		d.running(ctx.dev);
		spindle(ctx, "forward", 12000);
		step(ctx);
		step(ctx);
		spindle(ctx, "stopped", 0);
		const first = step(ctx); // still slowing down
		if (!first.writes.some(d.isStop) || running(ctx) !== true) failures.push(`${d.name}: M5 with the VFD running: stop must be sent and the VFD reported running until it reads stopped`);
		d.noOutput(ctx.dev);
		step(ctx);
		if (running(ctx) !== false) failures.push(`${d.name}: a VFD read as stopped after M5 must be reported stopped, got ${JSON.stringify(ctx.g.arborVFDStatus[0])}`);
		const idle = step(ctx);
		if (idle.reads || idle.writes.length) failures.push(`${d.name}: after a normal stop, an idle pass must not use the bus, got ${idle.reads} reads, writes ${JSON.stringify(idle.writes)}`);
	});

	check(`${d.name}: older arborctl-vars.g`, () => {
		const ctx = d.make();
		if (!Array.isArray(ctx.g.arborVFDRunSent) || ctx.g.arborVFDRunSent.length !== 1) {
			failures.push("arborctl-vars.g must declare arborVFDRunSent, one entry per spindle");
		}
		delete ctx.g.arborVFDRunSent;
		d.noOutput(ctx.dev);
		step(ctx);
		spindle(ctx, "forward", 12000);
		step(ctx);
		d.running(ctx.dev);
		spindle(ctx, "stopped", 0);
		const s = step(ctx);
		if (!s.writes.some(d.isStop)) failures.push(`${d.name}: without arborVFDRunSent from arborctl-vars.g, an M5 after M3 must still send stop`);
	});
}

if (failures.length) {
	console.error("check-stop-after-run: FAIL");
	for (const f of [...new Set(failures)]) console.error(`  ${f}`);
	process.exit(1);
}
console.log("check-stop-after-run: ok (an M5 right after M3 stops the VFD; H100, Shihlin SL3)");
