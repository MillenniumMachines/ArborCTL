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
 * The macros run through the evaluator in macro-eval.mjs, against the simulated SL3
 * in sim-vfd.mjs.
 *
 * Usage (from repo root): node dist/check-shihlin-sl3.mjs
 * Exit 0 = pass, 1 = violations.
 */
import { call } from "./macro-eval.mjs";
import { SL3, pass, sl3, spindle, vfdMachine } from "./sim-vfd.mjs";

const failures = [];

const { STATUS } = SL3;
const machine = (speedDisplay) => vfdMachine(sl3({ speedDisplay }), 0); // driver 0: Shihlin SL3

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
