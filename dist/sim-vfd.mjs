/**
 * Simulated VFDs and a one-spindle machine for the checks in dist/, run with the
 * evaluator in macro-eval.mjs. Each VFD records its reads and writes; the checks set
 * what it reports.
 */
import { Abort, call } from "./macro-eval.mjs";

/** Shihlin SL3 registers. */
export const SL3 = {
	MOTOR: 10501, // 05-01 .. 05-06: power (kW x 100), poles, V, Hz x 100, A x 100, RPM / 10
	LIMITS: 10100, // 01-00, 01-01: max, min frequency (0.01 Hz)
	SPEED_DISPLAY: 10008, // 00-08: speed at 60 Hz (0 = show frequency)
	STATUS: 4097, // H1001 .. H1007: status, set frequency, output frequency, A, V, -, alarm codes
	POWER: 4123, // H101B: output power
};

/** An SL3 for a 1.5 kW, 2-pole, 400 Hz, 24000 RPM spindle. */
export function sl3({ speedDisplay }) {
	const regs = new Map();
	const set = (addr, vals) => vals.forEach((v, i) => regs.set(addr + i, v));
	set(SL3.MOTOR, [150, 2, 220, 40000, 800, 2400]);
	set(SL3.LIMITS, [40000, 0]);
	set(SL3.SPEED_DISPLAY, [speedDisplay]);
	set(SL3.POWER, [13]);
	const writes = [];
	const reads = [];
	return {
		writes,
		reads,
		/** Status, set frequency and output frequency (registers' own units), alarm code. */
		state(status, setFreq, outFreq, alarm = 0) { set(SL3.STATUS, [status, setFreq, outFreq, 50, 22000, 0, alarm]); },
		read(addr) {
			reads.push(addr);
			return regs.get(addr);
		},
		write(addr, val) {
			writes.push([addr, val]);
			if (addr !== SL3.STATUS) regs.set(addr, val); // H1001 written is the run command, read is the status
		},
	};
}

/** H100 Modbus map (FluidNC): coils, set frequency, input registers from 0x0000. */
export const H100 = { FORWARD: 73, REVERSE: 74, STOP: 75, SET_HZ: 513, MAX_HZ: 5, MIN_HZ: 11 };

/** An H100 for a 400 Hz spindle: F005 400.0 Hz, F011 0 Hz. */
export function h100() {
	const hold = new Map([[H100.MAX_HZ, 4000], [H100.MIN_HZ, 0]]);
	let outDeciHz = 0;
	let setDeciHz = 0;
	const writes = [];
	const reads = [];
	return {
		writes,
		reads,
		/** Output frequency in 0.1 Hz: 0 = no output (stopped, or not started yet). */
		output(deciHz) { outDeciHz = deciHz; },
		read(addr, fn) {
			reads.push([fn, addr]);
			if (fn === 4) return [outDeciHz, setDeciHz, outDeciHz ? 25 : 0, 0, 3100, 2200][addr] ?? 0;
			return hold.get(addr);
		},
		write(addr, val, fn) {
			writes.push([fn, addr, val]);
			if (fn === 6 && addr === H100.SET_HZ) setDeciHz = val;
		},
	};
}

/** Huanyang HY02D223B: custom frames, not Modbus registers. */
export const HUANYANG = { CONTROL: 3, SET_HZ: 5, READ: 4, STOP: 0x08 };

export function huanyang() {
	let outCentiHz = 0;
	let setCentiHz = 0;
	const writes = [];
	const reads = [];
	return {
		writes,
		reads,
		silent: false,
		/** Output frequency in Hz, the set frequency with it. */
		output(hz) { outCentiHz = setCentiHz = hz * 100; },
		frame(bytes) {
			const [fn, , data] = bytes;
			if (fn === HUANYANG.READ) {
				reads.push(data);
				const val = [setCentiHz, outCentiHz, outCentiHz ? 25 : 0][data];
				return [1, fn, 3, Math.floor(val / 256), val % 256];
			}
			writes.push([fn, fn === HUANYANG.SET_HZ ? data * 256 + bytes[3] : data]);
			if (fn === HUANYANG.SET_HZ) setCentiHz = data * 256 + bytes[3];
			return [1, fn, bytes.length - 2, ...bytes.slice(2)];
		},
	};
}

/** Yalang YL620-A registers. */
export const YALANG = { MOTOR: 0x0c00, MAX_HZ: 5, MIN_HZ: 9, COMMAND: 0x2000, SET_HZ: 0x2001, STATE: 0x2008, STOP: 1 };

/** A Yalang for a 2-pole, 400 Hz spindle. */
export function yalang() {
	const regs = new Map([[YALANG.MOTOR, 80], [YALANG.MOTOR + 1, 220], [YALANG.MOTOR + 2, 2], [YALANG.MAX_HZ, 4000], [YALANG.MIN_HZ, 0]]);
	const writes = [];
	const reads = [];
	const output = (hz) => [0, hz ? 3 : 0, hz * 10, hz * 10, hz ? 25 : 0, 220, 310, 0, 0].forEach((v, i) => regs.set(YALANG.STATE + i, v));
	output(0);
	return { writes, reads, silent: false, output, read(addr) { reads.push(addr); return regs.get(addr); }, write(addr, val) { writes.push([addr, val]); } };
}

/** Registers and values of the simulated manual Modbus drive (arborModbusManualSpec). */
export const MANUAL = { SET_HZ: 5000, COMMAND: 5001, READ_HZ: 5002, FORWARD: 1, REVERSE: 2, STOP: 7 };

/** A drive for the manual Modbus driver, frequency in 0.1 Hz. */
export function manual() {
	let outDeciHz = 0;
	const writes = [];
	const reads = [];
	return {
		writes,
		reads,
		silent: false,
		output(hz) { outDeciHz = hz * 10; },
		read(addr) { reads.push(addr); return addr === MANUAL.READ_HZ ? outDeciHz : 0; },
		write(addr, val) { writes.push([addr, val]); },
	};
}

/** arborModbusManualSpec for manual(). readBack: whether it has a register to read the frequency from. */
export function manualSpec(readBack) {
	return [MANUAL.SET_HZ, MANUAL.COMMAND, readBack ? MANUAL.READ_HZ : 0, MANUAL.FORWARD, MANUAL.REVERSE, MANUAL.STOP, 1, 6, 1, 10, -1];
}

/** A one-spindle machine whose spindle 0 is driven by dev (driver index model, channel 2, address 1). */
export function vfdMachine(dev, model) {
	const ctx = {
		om: {
			limits: { spindles: 1 },
			spindles: [{ state: "stopped", active: 0, current: 0 }],
			state: { upTime: 1000, msUpTime: 0, thisInput: 11, status: "idle", atxPowerPort: null, atxPower: null },
			job: { file: { fileName: null } },
		},
		v: {}, p: {}, g: {}, log: [], dev,
	};
	call("sys/arborctl-vars.g", {}, ctx);
	Object.assign(ctx.g, { arborctlLdd: true });
	ctx.g.arborVFDConfig[0] = [model, 2, 1];
	ctx.g.arborVFDCommReady[0] = true;
	ctx.g.arborMotorSpec[0] = [1.5, 2, 220, 400, 8, 24000];
	ctx.g.arborWizardFreqLimits[0] = [0, 400];
	return ctx;
}

export function spindle(ctx, state, rpm) {
	Object.assign(ctx.om.spindles[0], { state, active: rpm, current: rpm });
}

/** One daemon pass for spindle 0. Returns an abort message, or null. */
export function pass(ctx) {
	ctx.om.state.upTime += 2;
	try {
		call("macro/private/control-spindle.g", { S: 0 }, ctx);
		return null;
	} catch (e) {
		if (e instanceof Abort) return e.msg;
		throw e;
	}
}
