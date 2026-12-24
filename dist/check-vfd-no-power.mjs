#!/usr/bin/env node
/**
 * An H100 that doesn't answer because it has no power (#36).
 *
 * RRF prints "no or bad response from Modbus device" for every write that gets no
 * reply. After a start the driver doesn't know whether the VFD is running, and it used
 * to send stop after every failed read: an error every 2 s until machine power was on.
 *
 * Checks, against a simulated VFD that can go silent:
 *   - Machine power off since the start: no writes and no "isn't responding", but the
 *     driver keeps reading. Once the VFD answers, no message, then quiet.
 *   - Power comes on and the VFD still doesn't answer: said once, after 10 s.
 *   - No power output set up, VFD silent since the start: one stop, said once.
 *   - A VFD that was running and stops answering: stop on every try while power is on
 *     (#23), once with power off, and again once it answers and is still running.
 *   - Power off, but the VFD has its own supply and is running: it's stopped.
 *   - Spindle commanded on: said at once, power off or not.
 *   - arborctl-vars.g declares arborVFDSayLostAt, and the driver works on a board that
 *     loaded an older arborctl-vars.g (no restart since the update).
 *
 * Usage (from repo root): node dist/check-vfd-no-power.mjs
 * Exit 0 = pass, 1 = violations.
 */
import { H100, h100, pass, spindle, vfdMachine } from "./sim-vfd.mjs";

const failures = [];
const LOST = "isn't responding";
const BACK = "is responding again";

/** A machine with an H100. power: true, false, or null for no power output. */
function machine({ power, answers }) {
	const dev = h100();
	const read = dev.read;
	let live = answers;
	dev.read = (addr, fn) => {
		const val = read(addr, fn);
		return live ? val : undefined;
	};
	const ctx = vfdMachine(dev, 5);
	const setPower = (on) => Object.assign(ctx.om.state, { atxPowerPort: on === null ? null : "relayctr", atxPower: on });
	setPower(power);
	return { ctx, dev, setPower, answer: (on) => { live = on; } };
}

/** Run n passes, 2 s apart; what they sent and said. */
function passes(m, n) {
	const w0 = m.dev.writes.length;
	const r0 = m.dev.reads.length;
	const l0 = m.ctx.log.length;
	for (let i = 0; i < n; i++) {
		const err = pass(m.ctx);
		if (err) throw new Error(`aborted: ${err}`);
	}
	const writes = m.dev.writes.slice(w0);
	const log = m.ctx.log.slice(l0);
	return {
		writes,
		stops: writes.filter(([fn, addr]) => fn === 5 && addr === H100.STOP).length,
		reads: m.dev.reads.length - r0,
		lost: log.filter((l) => l.includes(LOST)).length,
		back: log.filter((l) => l.includes(BACK)).length,
	};
}

function check(name, fn) {
	const want = (what, got, ok) => { if (!ok) failures.push(`${name}: ${what}, got ${JSON.stringify(got)}`); };
	try { fn(want); } catch (e) { failures.push(`${name}: the check can't run the macros: ${e.message}`); }
}

/** A machine whose VFD was read at 200.0 Hz with the spindle on, then stopped answering. */
function lostWhileRunning() {
	const m = machine({ power: true, answers: true });
	passes(m, 1);
	spindle(m.ctx, "forward", 12000);
	passes(m, 1);
	m.dev.output(2000);
	passes(m, 1);
	m.answer(false);
	return m;
}

for (const older of [false, true]) {
	check(`power off since the start${older ? ", older arborctl-vars.g" : ""}`, (want) => {
		const m = machine({ power: false, answers: false });
		want("arborctl-vars.g must declare arborVFDSayLostAt, one entry per spindle", m.ctx.g.arborVFDSayLostAt, m.ctx.g.arborVFDSayLostAt?.length === 1);
		if (older) delete m.ctx.g.arborVFDSayLostAt;
		const off = passes(m, 30);
		want("no writes while the VFD has no power", off.writes, off.writes.length === 0);
		want("no 'isn't responding' while machine power is off", off.lost, off.lost === 0);
		want("the driver must keep reading", off.reads, off.reads >= 30);
		want("the VFD must be marked as not answering (the page shows it)", m.ctx.g.arborVFDCommLost[0], m.ctx.g.arborVFDCommLost[0] === true);

		m.setPower(true);
		const starting = passes(m, 2);
		m.answer(true);
		const on = passes(m, 2);
		want("no messages or writes while the VFD starts and answers", [starting, on], !(starting.lost + on.lost + on.back + starting.writes.length + on.writes.length));
		want("the VFD must be marked as answering", m.ctx.g.arborVFDCommLost[0], m.ctx.g.arborVFDCommLost[0] === false);
		const idle = passes(m, 3);
		want("once read as stopped, a pass must not use the bus", idle, idle.reads === 0 && idle.writes.length === 0);
	});
}

check("power comes on, VFD still silent", (want) => {
	const m = machine({ power: false, answers: false });
	passes(m, 5);
	m.setPower(true);
	const early = passes(m, 3);
	const later = passes(m, 20);
	want("not said in the first seconds, while the VFD starts", early.lost, early.lost === 0);
	want("'isn't responding' said once", later.lost, later.lost === 1);
	want("no writes: the VFD had no power before", [early.writes, later.writes], early.writes.length + later.writes.length === 0);
	m.answer(true);
	const back = passes(m, 6);
	want("'is responding again' said once", back.back, back.back === 1);
});

for (const power of [null, true]) {
	check(`VFD silent since the start, ${power === null ? "no power output" : "power on"}`, (want) => {
		const m = machine({ power, answers: false });
		const s = passes(m, 30);
		want("stop sent once", s.writes, s.stops === 1 && s.writes.length === 1);
		want("'isn't responding' said once", s.lost, s.lost === 1);
	});
}

check("lost while running, power on", (want) => {
	const m = lostWhileRunning();
	const on = passes(m, 1);
	want("said at once", on.lost, on.lost === 1);
	spindle(m.ctx, "stopped", 0); // M5
	const off = passes(m, 10);
	want("stop sent on every try", off.stops, off.stops >= 9);
	m.answer(true);
	const back = passes(m, 1);
	want("a VFD that answers and is still running must be sent stop", back.writes, back.stops === 1);
	want("'is responding again' said once", back.back, back.back === 1);
});

check("lost with machine power, spindle running", (want) => {
	const m = lostWhileRunning();
	spindle(m.ctx, "stopped", 0);
	m.setPower(false);
	const s = passes(m, 10);
	want("stop sent once", s.writes, s.stops === 1 && s.writes.length === 1);
	m.setPower(true);
	m.answer(true); // on its own supply, still running
	const back = passes(m, 1);
	want("a VFD that answers and is still running must be sent stop", back.writes, back.stops === 1);
});

check("power off, VFD on its own supply and running", (want) => {
	const m = machine({ power: false, answers: true });
	m.dev.output(2000);
	const s = passes(m, 1);
	want("stop must be sent", s.writes, s.stops === 1);
});

check("spindle commanded on with power off", (want) => {
	const m = machine({ power: false, answers: false });
	passes(m, 3);
	spindle(m.ctx, "forward", 12000);
	const s = passes(m, 5);
	want("'isn't responding' said once", s.lost, s.lost === 1);
	want("no run command without a reading", s.writes, s.writes.length === 0);
});

if (failures.length) {
	console.error("check-vfd-no-power: FAIL");
	for (const f of [...new Set(failures)]) console.error(`  ${f}`);
	process.exit(1);
}
console.log("check-vfd-no-power: ok (H100 without power: no repeated errors, and a running VFD is still stopped)");
