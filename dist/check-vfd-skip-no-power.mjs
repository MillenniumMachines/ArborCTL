#!/usr/bin/env node
/**
 * A Huanyang, manual Modbus or Yalang VFD that doesn't answer because it has no power
 * (#38, #39, #40). For the H100 see check-vfd-no-power.mjs.
 *
 * These drivers printed errors or messages on every daemon pass until machine power was
 * on. Now a driver that gets no reply with machine power and RRF's spindle off sets
 * arborVFDSkipUntil, and control-spindle.g skips it until power has been on for 10 s.
 *
 * Checks, against simulated VFDs that can go silent (passes are 2 s apart):
 *   - Machine power off since the start: one try, then nothing in the console and
 *     nothing on the bus.
 *   - Power comes on: nothing for the first seconds, while the VFD starts, then it's read.
 *     If it still doesn't answer, the driver tries again on every pass, as before.
 *   - Power off, but the VFD has its own supply and is running: it's stopped, and the
 *     driver isn't skipped.
 *   - The VFD loses power while running, then M5: stop is sent once (Huanyang, manual), or
 *     the driver keeps reading and stops it if it answers (Yalang, whose failed reads
 *     print nothing).
 *   - The spindle is commanded on: the driver runs at once, and the M5 after it sends stop.
 *   - No power output set up: the driver is never skipped.
 *   - arborctl-vars.g declares arborVFDSkipUntil, and the drivers work on a board that
 *     loaded an older arborctl-vars.g (no restart since the update).
 *
 * Usage (from repo root): node dist/check-vfd-skip-no-power.mjs
 * Exit 0 = pass, 1 = violations.
 */
import { HUANYANG, MANUAL, YALANG, huanyang, manual, manualSpec, pass, spindle, vfdMachine, yalang } from "./sim-vfd.mjs";

const failures = [];

/** errors: what the one try at the start may print. */
const DRIVERS = [
	{ name: "Huanyang", index: 1, dev: huanyang, errors: 3, isStop: ([fn, val]) => fn === HUANYANG.CONTROL && val === HUANYANG.STOP },
	{ name: "manual Modbus", index: 3, dev: manual, spec: manualSpec(true), errors: 2, isStop: ([addr, val]) => addr === MANUAL.COMMAND && val === MANUAL.STOP },
	{ name: "manual Modbus, no read register", index: 3, dev: manual, spec: manualSpec(false), errors: 2, isStop: ([addr, val]) => addr === MANUAL.COMMAND && val === MANUAL.STOP },
	{ name: "Yalang", index: 2, dev: yalang, errors: 0, isStop: ([addr, val]) => addr === YALANG.COMMAND && val === YALANG.STOP },
];

/** power: true, false, or null for no power output. */
function machine(d, { power, silent, older = false }) {
	const dev = d.dev();
	dev.silent = silent;
	const ctx = vfdMachine(dev, d.index);
	if (d.spec) ctx.g.arborModbusManualSpec[0] = d.spec;
	if (older) delete ctx.g.arborVFDSkipUntil;
	const setPower = (on) => Object.assign(ctx.om.state, { atxPowerPort: on === null ? null : "relayctr", atxPower: on });
	setPower(power);
	return { d, ctx, dev, setPower };
}

/** Run n passes; what they printed and put on the bus. */
function passes(m, n) {
	const w0 = m.dev.writes.length;
	const r0 = m.dev.reads.length;
	const l0 = m.ctx.log.length;
	for (let i = 0; i < n; i++) {
		const err = pass(m.ctx);
		if (err) throw new Error(`aborted: ${err}`);
		if (m.ctx.g.arborCtlLock !== null) throw new Error("the driver lock wasn't freed");
	}
	const writes = m.dev.writes.slice(w0);
	const log = m.ctx.log.slice(l0).filter((l) => !l.startsWith("write "));
	return {
		stops: writes.filter(m.d.isStop).length,
		bus: writes.length + m.dev.reads.length - r0,
		errors: log.filter((l) => l.startsWith("Error:")).length,
		said: log.filter((l) => !l.startsWith("Error:") && !/motor data|Min Hz|Configuration|Current=|Max Speed/.test(l)),
	};
}

/** A VFD read as running at 200 Hz with the spindle on. */
function running(d) {
	const m = machine(d, { power: true, silent: false });
	passes(m, 1);
	spindle(m.ctx, "forward", 12000);
	passes(m, 1);
	m.dev.output(200);
	passes(m, 2);
	return m;
}

for (const d of DRIVERS) {
	const check = (name, fn) => {
		const want = (what, got, ok) => { if (!ok) failures.push(`${d.name}, ${name}: ${what}, got ${JSON.stringify(got)}`); };
		try { fn(want); } catch (e) { failures.push(`${d.name}, ${name}: the check can't run the macros: ${e.message}`); }
	};
	const quiet = (r) => r.errors === 0 && r.said.length === 0;

	for (const older of [false, true]) {
		check(`power off since the start${older ? ", older arborctl-vars.g" : ""}`, (want) => {
			const m = machine(d, { power: false, silent: true, older });
			if (!older) want("arborctl-vars.g must declare arborVFDSkipUntil, one entry per spindle", m.ctx.g.arborVFDSkipUntil, m.ctx.g.arborVFDSkipUntil?.length === 1);
			const first = passes(m, 1);
			want(`one try, at most ${d.errors} errors and no messages`, first, first.bus > 0 && first.errors <= d.errors && first.said.length === 0);
			const off = passes(m, 30);
			want("nothing printed or sent after that", off, quiet(off) && off.bus === 0);

			m.setPower(true);
			const starting = passes(m, 3);
			want("nothing printed or sent while the VFD starts", starting, quiet(starting) && starting.bus === 0);
			m.dev.silent = false;
			const on = passes(m, 6);
			want("the VFD must be read once power has been on for 10 s", on, on.bus > 0 && quiet(on));
			want("the driver must no longer be skipped", m.ctx.g.arborVFDSkipUntil, m.ctx.g.arborVFDSkipUntil?.[0] === null);
		});
	}

	check("power comes on, VFD still silent", (want) => {
		const m = machine(d, { power: false, silent: true });
		passes(m, 5);
		m.setPower(true);
		passes(m, 6);
		const on = passes(m, 5);
		want("the driver must try again, and say so", on, on.bus > 0 && on.errors + on.said.length >= 5);
	});

	check("stopped normally, then power off", (want) => {
		const m = running(d);
		spindle(m.ctx, "stopped", 0);
		passes(m, 1);
		m.dev.output(0);
		passes(m, 2);
		m.setPower(false);
		m.dev.silent = true;
		const first = passes(m, 1);
		const off = passes(m, 30);
		want(`at most ${d.errors} errors, once`, [first, off], first.errors <= d.errors && first.said.length === 0 && quiet(off) && off.bus === 0);
	});

	check("power off, VFD on its own supply and running", (want) => {
		const m = machine(d, { power: false, silent: false });
		m.dev.output(200);
		const s = passes(m, 1);
		want("stop must be sent", s, s.stops >= 1);
		m.dev.output(0);
		const after = passes(m, 5);
		want("a VFD that answers must not be skipped", after, after.bus >= 5);
	});

	check("power lost while running, then M5", (want) => {
		const m = running(d);
		m.setPower(false);
		m.dev.silent = true;
		passes(m, 2);
		want("the driver must not be skipped while the spindle should run", m.ctx.g.arborVFDSkipUntil, m.ctx.g.arborVFDSkipUntil?.[0] === null);
		spindle(m.ctx, "stopped", 0);
		const s = passes(m, 1);
		const off = passes(m, 10);
		want("nothing printed after the first pass", off, quiet(off));
		if (d.index === 2) {
			want("the driver must keep reading a VFD last seen running", off, off.bus >= 10);
			m.dev.silent = false; // on its own supply, still running
			const back = passes(m, 1);
			want("a VFD that answers and is still running must be sent stop", back, back.stops === 1);
		} else {
			want("stop must be sent once", [s, off], s.stops === 1 && off.stops === 0);
		}
	});

	check("spindle commanded on while skipped", (want) => {
		const m = machine(d, { power: false, silent: true });
		passes(m, 3);
		spindle(m.ctx, "forward", 12000);
		m.dev.silent = false; // on its own supply after all
		const on = passes(m, 1);
		want("the driver must run at once", on, on.bus > 0);
		m.dev.output(200);
		passes(m, 1);
		m.dev.silent = true;
		passes(m, 1);
		spindle(m.ctx, "stopped", 0);
		const off = passes(m, 1);
		m.dev.silent = false;
		const next = passes(m, 1);
		want("the M5 after it must send stop", [off, next], off.stops + next.stops >= 1);
	});

	for (const power of [null, true]) {
		check(`VFD silent, ${power === null ? "no power output" : "power on"}`, (want) => {
			const m = machine(d, { power, silent: true });
			const s = passes(m, 10);
			want("the driver must not be skipped", [s, m.ctx.g.arborVFDSkipUntil], s.bus >= 10 && m.ctx.g.arborVFDSkipUntil?.[0] === null);
		});
	}
}

if (failures.length) {
	console.error("check-vfd-skip-no-power: FAIL");
	for (const f of [...new Set(failures)]) console.error(`  ${f}`);
	process.exit(1);
}
console.log("check-vfd-skip-no-power: ok (Huanyang, manual Modbus and Yalang without power: one try, then quiet until power is on)");
