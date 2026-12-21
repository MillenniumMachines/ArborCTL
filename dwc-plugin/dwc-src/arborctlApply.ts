/**
 * Shared ArborCTL Apply contract: write arborctl-user-vars.g, M98 reload, run config.g.
 * Used by ArborCTL.vue; mirrored by NeXT VfdPanel (same file format / M98 sequence).
 */

export const ARBORCTL_USER_VARS_PATH = "0:/sys/arborctl-user-vars.g";

export const FALLBACK_ARBOR_MODELS = [
    "Shihlin SL3",
    "Huanyang HY02D223",
    "Yalang YL620-A",
    "Manual Modbus (experimental)",
    "TH Servo (preliminary)",
    "H100"
] as const;

export const FALLBACK_ARBOR_INTERNAL_NAMES = [
    "shihlin-sl3",
    "huanyang-hy02d223b",
    "yalang-yl620a",
    "modbus-manual-experimental",
    "th-servo",
    "h100"
] as const;

export const MANUAL_MODBUS_INDEX = 3;
/** TH servo: runs on RPM, its driver doesn't use the Hz limits. */
export const TH_SERVO_INDEX = 4;

/** RRF 3.7: P0/P1 are USB CDC. Only hardware UARTs are selectable for Modbus. */
export const ARBOR_DEFAULT_UART_CHANNEL = 2;

export const ARBOR_UART_CHANNELS: Array<{ text: string; value: number }> = [
    { text: "P2 (first UART / RS485)", value: 2 },
    { text: "P3 (second UART / header)", value: 3 }
];

export function isArborUartChannel(channel: number): boolean {
    return channel === 2 || channel === 3;
}

export function clampArborUartChannel(channel: number): number {
    return isArborUartChannel(channel) ? channel : ARBOR_DEFAULT_UART_CHANNEL;
}

export interface ArborCtlApplyForm {
    channel: number;
    baud: number;
    address: number;
    typeIndex: number;
    spindleId: number;
    motorW: number;
    motorPoles: number;
    motorV: number;
    motorF: number;
    motorI: number;
    motorR: number;
    accelSec: number;
    decelSec: number;
    manualSpec?: number[];
}

export interface ArborCtlHzLimits {
    t: number;
    e: number;
}

/** A spindle's RPM range, as RRF reports it in spindles[].min / max. */
export interface SpindleRpmRange {
    min: number;
    max: number;
}

/**
 * The RPM range of an object model spindle, or null while min or max is missing.
 * RRF reports both only to verbose queries, so DWC's copy can lack them (#26).
 */
export function spindleRpmRange(spindle: unknown): SpindleRpmRange | null {
    if (spindle == null || typeof spindle !== "object") {
        return null;
    }
    const { min, max } = spindle as { min?: unknown; max?: unknown };
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) {
        return null;
    }
    return { min, max };
}

/**
 * The VFD's min / max frequency for a spindle RPM range (Hz = RPM × poles / 120),
 * capped at the motor's rated Hz. Null when the range or the motor isn't known.
 */
export function spindleHzLimits(
    range: SpindleRpmRange | null,
    poles: number,
    ratedHz: number
): ArborCtlHzLimits | null {
    if (range == null || !(poles > 0) || !(ratedHz > 0)) {
        return null;
    }
    return {
        t: Math.min(ratedHz, Math.ceil((range.min / 120) * poles)),
        e: Math.min(ratedHz, Math.ceil((range.max / 120) * poles))
    };
}

/** Whether the driver writes the Hz limits to the VFD (all but the TH servo). */
export function usesHzLimits(typeIndex: number): boolean {
    return typeIndex !== TH_SERVO_INDEX;
}

/** Why Save or Apply mustn't send these limits to the VFD, or null when they may. */
export function hzLimitsProblem(hz: ArborCtlHzLimits | null): string | null {
    if (hz == null) {
        return "The spindle's RPM range hasn't been read from the machine yet.";
    }
    if (!(hz.e > 0)) {
        return "The spindle's maximum RPM is 0. Set its RPM range with L on its M950 line, e.g. L0:24000.";
    }
    if (hz.t < 0 || hz.t > hz.e) {
        return "The spindle's minimum RPM is above its maximum. Check L on its M950 line.";
    }
    return null;
}

export function runArborCtlHzLimitsSelfTest(): void {
    const eq = (got: unknown, want: unknown, what: string) => {
        if (JSON.stringify(got) !== JSON.stringify(want)) {
            throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
        }
    };
    eq(spindleRpmRange({ state: "stopped", min: 0, max: 24000 }), { min: 0, max: 24000 }, "spindleRpmRange");
    eq(spindleRpmRange({ state: "stopped", min: null, max: null }), null, "spindleRpmRange: verbose fields missing");
    eq(spindleRpmRange({ min: 0 }), null, "spindleRpmRange: max missing");
    eq(spindleRpmRange({ min: 0, max: NaN }), null, "spindleRpmRange: max not a number");
    eq(spindleRpmRange(null), null, "spindleRpmRange: no spindle");

    eq(spindleHzLimits({ min: 0, max: 24000 }, 2, 400), { t: 0, e: 400 }, "spindleHzLimits 2-pole 24k");
    eq(spindleHzLimits({ min: 6000, max: 24000 }, 2, 400), { t: 100, e: 400 }, "spindleHzLimits minimum");
    eq(spindleHzLimits({ min: 0, max: 30000 }, 2, 400), { t: 0, e: 400 }, "spindleHzLimits capped at rated Hz");
    eq(spindleHzLimits({ min: 0, max: 12000 }, 4, 400), { t: 0, e: 400 }, "spindleHzLimits 4-pole");
    eq(spindleHzLimits({ min: 0, max: 18000 }, 2, 400), { t: 0, e: 300 }, "spindleHzLimits below rated Hz");
    eq(spindleHzLimits({ min: 0, max: 0 }, 2, 400), { t: 0, e: 0 }, "spindleHzLimits 0 RPM stays 0");
    eq(spindleHzLimits(null, 2, 400), null, "spindleHzLimits: range unknown");
    eq(spindleHzLimits({ min: 0, max: 24000 }, 0, 400), null, "spindleHzLimits: no poles");
    eq(spindleHzLimits({ min: 0, max: 24000 }, 2, 0), null, "spindleHzLimits: no rated Hz");

    eq(usesHzLimits(0), true, "usesHzLimits Shihlin SL3");
    eq(usesHzLimits(5), true, "usesHzLimits H100");
    eq(usesHzLimits(TH_SERVO_INDEX), false, "usesHzLimits TH servo");

    eq(hzLimitsProblem({ t: 0, e: 400 }), null, "hzLimitsProblem: fine");
    eq(hzLimitsProblem({ t: 400, e: 400 }), null, "hzLimitsProblem: min = max is fine");
    eq(typeof hzLimitsProblem(null), "string", "hzLimitsProblem: unknown");
    eq(/M950/.test(hzLimitsProblem({ t: 0, e: 0 }) ?? ""), true, "hzLimitsProblem: 0 Hz maximum names M950");
    eq(typeof hzLimitsProblem({ t: 0, e: -1 }), "string", "hzLimitsProblem: negative maximum");
    eq(typeof hzLimitsProblem({ t: 300, e: 200 }), "string", "hzLimitsProblem: minimum above maximum");
    eq(typeof hzLimitsProblem({ t: -1, e: 200 }), "string", "hzLimitsProblem: negative minimum");
}

export function arborInternalName(
    typeIndex: number,
    internalNames?: string[] | null
): string {
    if (Array.isArray(internalNames) && internalNames[typeIndex] != null) {
        return String(internalNames[typeIndex]);
    }
    return FALLBACK_ARBOR_INTERNAL_NAMES[typeIndex] ?? FALLBACK_ARBOR_INTERNAL_NAMES[0];
}

export function arborTypeName(
    typeIndex: number,
    models?: string[] | null
): string {
    if (Array.isArray(models) && models[typeIndex] != null) {
        return String(models[typeIndex]);
    }
    return FALLBACK_ARBOR_MODELS[typeIndex] ?? `Type ${typeIndex}`;
}

/** Build arborctl-user-vars.g content (same shape as DWC Save/Apply). */
export function buildArborCtlUserVarsFile(
    f: ArborCtlApplyForm,
    hz: ArborCtlHzLimits,
    typeName: string
): string {
    const channel = clampArborUartChannel(f.channel);
    const lines = [
        "; ArborCtl User Variables",
        ";",
        "; This file is automatically generated by the ArborCTL DWC plugin / nxt VFD tab.",
        "; You can edit this file manually at your own risk.",
        "",
        "; ArborCtl Configuration",
        "; UART Configuration",
        `M575 P${channel} B${f.baud} S7 ; Configure UART for Modbus RTU`,
        "",
        "; VFD Configuration",
        `; Type: ${typeName} Channel: ${channel} Address: ${f.address}`,
        `set global.arborVFDConfig[${f.spindleId}] = {${f.typeIndex}, ${channel}, ${f.address}} ; VFD configuration`,
        `set global.arborMotorSpec[${f.spindleId}] = {${f.motorW}, ${f.motorPoles}, ${f.motorV}, ${f.motorF}, ${f.motorI}, ${f.motorR}} ; Wizard motor (kW,poles,V,Hz,A,RPM)`,
        `set global.arborWizardFreqLimits[${f.spindleId}] = {${hz.t}, ${hz.e}} ; Min/max Hz from spindle limits`,
        `set global.arborWizardRamp[${f.spindleId}] = {${f.accelSec}, ${f.decelSec}} ; Accel/decel seconds`,
        ""
    ];
    if (f.typeIndex === MANUAL_MODBUS_INDEX && Array.isArray(f.manualSpec)) {
        lines.push(
            `set global.arborModbusManualSpec[${f.spindleId}] = {${f.manualSpec.join(
                ", "
            )}} ; Manual Modbus (experimental) — see doc/modbus-manual-experimental.md`,
            ""
        );
    }
    return lines.join("\n");
}

/** M98 path to run the selected driver's config.g after user-vars reload. */
export function buildArborCtlConfigCode(
    f: ArborCtlApplyForm,
    hz: ArborCtlHzLimits,
    internalName: string
): string {
    const channel = clampArborUartChannel(f.channel);
    return (
        `M98 P"arborctl/${internalName}/config.g" B${f.baud} C${channel} A${f.address} S${f.spindleId} ` +
        `W${f.motorW} U${f.motorPoles} V${f.motorV} F${f.motorF} I${f.motorI} R${f.motorR} ` +
        `T${hz.t} E${hz.e} J${f.accelSec} K${f.decelSec}`
    );
}
