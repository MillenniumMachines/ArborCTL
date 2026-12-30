; huanyang-hy02d223b/control.g - Huanyang HY02D223B VFD implementation
; This file implements specific commands for the Huanyang HY02D223B VFD
; This VFD is NOT Modbus compatible, so we have to use custom protocol
; with the Huanyang VFD protocol to control it
;
; All Huanyang serial calls go through M2604.g so a timeout does not
; abort the caller macro.

if { !exists(param.A) }
    abort { "ArborCtl: No address specified!" }

if { !exists(param.C) }
    abort { "ArborCtl: No channel specified!" }

if { !exists(param.S) }
    abort { "ArborCtl: No spindle specified!" }

; Initialize motor data if needed
if { global.arborState[param.S][0] == null }
    set global.arborState[param.S][0] = { vector(10, null) }

; Huanyang clones can be slow between request/response frames.
; Use the same conservative pacing as config/probe flows.
var cmdWait = 250

; Parameter codes for Huanyang protocol as constants
var REG_MAX_FREQ = 0x05         ; PD005: Max operating frequency
var REG_MIN_FREQ = 0x0B         ; PD011: Frequency lower limit
var REG_MOTOR_VOLTAGE = 0x8D    ; PD141: Rated motor voltage
var REG_MOTOR_CURRENT = 0x8E    ; PD142: Rated motor current
var REG_MOTOR_POLES = 0x8F      ; PD143: Number of motor poles
var REG_MOTOR_SPEED = 0x90      ; PD144: Rated rotation speed

; Initialize VFD Status objects if not already done
if { global.arborVFDStatus[param.S] == null }
    set global.arborVFDStatus[param.S] = { vector(5, 0) }
    set global.arborVFDStatus[param.S][0] = false
    set global.arborVFDStatus[param.S][1] = 0
    set global.arborVFDStatus[param.S][2] = 0
    set global.arborVFDStatus[param.S][3] = 0
    set global.arborVFDStatus[param.S][4] = true

; Initialize VFD Power objects if not already done
if { global.arborVFDPower[param.S] == null }
    set global.arborVFDPower[param.S] = { vector(2, 0) }
    set global.arborVFDPower[param.S][0] = 0
    set global.arborVFDPower[param.S][1] = 0

; Always gather Motor Configuration from VFD if not already loaded
if { global.arborState[param.S][3] == null }
    ; Prefer wizard-saved motor + Hz limits when PD reads (0x01) are not
    ; supported by the VFD (common on clones that still answer 0x04 status).
    var haveWizardMotor = { exists(global.arborMotorSpec) && global.arborMotorSpec[param.S] != null && exists(global.arborWizardFreqLimits) && global.arborWizardFreqLimits[param.S] != null }
    if { var.haveWizardMotor }
        var wizMs = global.arborMotorSpec[param.S]
        var wizFl = global.arborWizardFreqLimits[param.S]
        var motorCfg = { vector(6, 0) }
        set var.motorCfg[0] = var.wizMs[0]
        set var.motorCfg[1] = var.wizMs[1]
        set var.motorCfg[2] = var.wizMs[2]
        set var.motorCfg[3] = var.wizMs[3]
        set var.motorCfg[4] = var.wizMs[4]
        set var.motorCfg[5] = var.wizMs[5]
        var freqConv = { vector(1, 1.0) }
        set global.arborState[param.S][0] = { var.motorCfg, var.freqConv, 0 }
        set global.arborState[param.S][3] = { var.wizFl[0], var.wizFl[1] }
        echo { "ArborCtl: Huanyang motor data from wizard (PD reads skipped)." }
        echo { "  Min Hz=" ^ var.wizFl[0] ^ " Max Hz=" ^ var.wizFl[1] }
    if { !var.haveWizardMotor }
        ; Avoid fragile PD readback during runtime init on Huanyang clones.
        ; Use conservative defaults so start/stop control can still run.
        var fallbackPoles = 2
        var fallbackMinFreq = 0
        var fallbackMaxFreq = 400
        var motorCfg = { vector(6, 0) }
        set var.motorCfg[0] = 1.5
        set var.motorCfg[1] = var.fallbackPoles
        set var.motorCfg[2] = 110
        set var.motorCfg[3] = 400
        set var.motorCfg[4] = 7.0
        set var.motorCfg[5] = 24000
        var freqConv = { vector(1, 1.0) }
        set global.arborState[param.S][0] = { var.motorCfg, var.freqConv, 0 }
        set global.arborState[param.S][3] = { var.fallbackMinFreq, var.fallbackMaxFreq }
        echo { "ArborCtl: Huanyang fallback motor data active for spindle " ^ param.S ^ "." }

; Determine what the spindle should be doing based on RRF's state
var shouldRun = { (spindles[param.S].state == "forward" || spindles[param.S].state == "reverse") && spindles[param.S].active > 0 }

; Machine power off (RRF's power output, M80 / M81) and the spindle should be off: the VFD
; normally has no power then either, so no reply is expected (#38).
var noPower = { !var.shouldRun && state.atxPowerPort != null && state.atxPower != true }

; Read current VFD status via send.g

; Read set frequency
M2604 P{param.C} A{param.A} B{{0x04, 0x03, 0x00, 0x00, 0x00}} R5
G4 P{var.cmdWait}
var rawSetFreq = { global.arborRetVal }

; Read output frequency
M2604 P{param.C} A{param.A} B{{0x04, 0x03, 0x01, 0x00, 0x00}} R5
G4 P{var.cmdWait}
var rawOutFreq = { global.arborRetVal }

; Read output current
M2604 P{param.C} A{param.A} B{{0x04, 0x03, 0x02, 0x00, 0x00}} R5
G4 P{var.cmdWait}
var rawCurrent = { global.arborRetVal }

; Make sure we have all the data we need
var badSetFreq = { var.rawSetFreq == null || #var.rawSetFreq < 5 }
var badOutFreq = { var.rawOutFreq == null || #var.rawOutFreq < 5 }
var badOutCurrent = { var.rawCurrent == null || #var.rawCurrent < 5 }
var haveStatusFrame = { !(var.badSetFreq || var.badOutFreq || var.badOutCurrent) }
var gotReply = { var.rawSetFreq != null || var.rawOutFreq != null || var.rawCurrent != null }
if { !var.haveStatusFrame && !var.noPower }
    echo { "ArborCtl: Huanyang status poll incomplete on spindle " ^ param.S ^ " (continuing with best-effort control)." }

; Parse values from the responses
var setFreq = 0.0
var currentFreq = 0.0
var outputCurrent = 0.0
var vfdRunning = false
if { var.haveStatusFrame }
    set var.setFreq = { (var.rawSetFreq[3] * 256 + var.rawSetFreq[4]) / 100.0 }
    set var.currentFreq = { (var.rawOutFreq[3] * 256 + var.rawOutFreq[4]) / 100.0 }
    set var.outputCurrent = { (var.rawCurrent[3] * 256 + var.rawCurrent[4]) / 10.0 }
    set var.vfdRunning = { var.currentFreq > 0.1 || var.setFreq > 0.1 }
if { global.arborState[param.S][0][2] == null }
    set global.arborState[param.S][0] = { global.arborState[param.S][0][0], global.arborState[param.S][0][1], 0 }
var trackedDirection = { global.arborState[param.S][0][2] }
if { var.haveStatusFrame && !var.vfdRunning }
    set var.trackedDirection = { 0 }
var vfdForward = { var.vfdRunning && var.trackedDirection > 0 }
var vfdReverse = { var.vfdRunning && var.trackedDirection < 0 }
var reportedDirection = { var.vfdRunning ? var.trackedDirection : 0 }
var numPoles = { global.arborState[param.S][0][0][1] }
var newFreq = { 0 }

var commandChange = { false }

; Stop if RRF wants off and we cannot prove the VFD is already stopped.
; A failed 0x04 poll must not skip 0x08 (vfdRunning stays false).
var lastReportedRunning = { global.arborVFDStatus[param.S][0] }
var commandedRun = { var.trackedDirection != 0 }
var stopNeeded = { var.vfdRunning || var.lastReportedRunning || var.commandedRun }
var doStop = { !var.shouldRun && var.stopNeeded }

if { var.doStop }
    echo { "ArborCtl: Stopping spindle " ^ param.S }
    ; Set frequency to 0 (not a negative). Control stop byte is 0x08, not -1.
    M2604 P{param.C} A{param.A} B{{0x05, 0x02, 0x00, 0x00}} R4
    G4 P{var.cmdWait}
    if { global.arborRetVal != null }
        set var.gotReply = true

    ; Stop spindle
    M2604 P{param.C} A{param.A} B{{0x03, 0x01, 0x08}} R3
    G4 P{var.cmdWait}
    if { global.arborRetVal != null }
        set var.gotReply = true

    set var.reportedDirection = { 0 }
    set var.commandChange = { true }
elif { var.shouldRun }
    ; Calculate the frequency to set based on the rpm requested
    var maxFreq = { global.arborState[param.S][3][1] }
    var minFreq = { global.arborState[param.S][3][0] }

    ; f = |RPM| x poles / 120 — abs so reverse never yields a negative Hz
    var cmdRpm = { abs(spindles[param.S].active) }
    set var.newFreq = { min(var.maxFreq, max(var.minFreq, (var.cmdRpm * var.numPoles) / 120)) }

    ; Huanyang protocol expects frequency in 0.01Hz units
    var scaledFreq = { floor(var.newFreq * 100) }
    if { var.scaledFreq < 0 }
        set var.scaledFreq = 0
    var freqHigh = { floor(var.scaledFreq / 256) }
    var freqLow = { var.scaledFreq - (var.freqHigh * 256) }
    if { var.freqHigh < 0 }
        set var.freqHigh = 0
    if { var.freqLow < 0 }
        set var.freqLow = 0

    ; Check if current frequency doesn't match the requested one
    var currentScaledFreq = { floor(var.setFreq * 100) }

    if { var.currentScaledFreq != var.scaledFreq }
        echo { "ArborCtl: Setting spindle " ^ param.S ^ " to " ^ var.newFreq ^ " Hz" }
        echo { "ArborCtl: poles=" ^ var.numPoles ^ " cmdRPM=" ^ var.cmdRpm }
        M2604 P{param.C} A{param.A} B{{0x05, 0x02, var.freqHigh, var.freqLow}} R4
        G4 P{var.cmdWait}
        set var.commandChange = { true }

    ; After restart, direction is unknown - stop before reissuing
    if { var.vfdRunning && var.trackedDirection == 0 }
        echo { "ArborCtl: Spindle " ^ param.S ^ " direction is unknown - stopping before restart" }
        M2604 P{param.C} A{param.A} B{{0x05, 0x02, 0x00, 0x00}} R4
        G4 P{var.cmdWait}
        M2604 P{param.C} A{param.A} B{{0x03, 0x01, 0x08}} R3
        G4 P{var.cmdWait}
        set var.reportedDirection = { 0 }
        set var.commandChange = { true }

    ; Start spindle in the requested direction if needed
    elif { spindles[param.S].state == "forward" }
        if { !var.vfdRunning || !var.vfdForward }
            echo { "ArborCtl: Starting spindle " ^ param.S ^ " in forward direction" }
            M2604 P{param.C} A{param.A} B{{0x03, 0x01, 0x01}} R3
            G4 P{var.cmdWait}
            set var.reportedDirection = { 1 }
            set var.commandChange = { true }

    elif { spindles[param.S].state == "reverse" }
        if { !var.vfdRunning || !var.vfdReverse }
            echo { "ArborCtl: Starting spindle " ^ param.S ^ " in reverse direction" }
            M2604 P{param.C} A{param.A} B{{0x03, 0x01, 0x11}} R3
            G4 P{var.cmdWait}
            set var.reportedDirection = { -1 }
            set var.commandChange = { true }

; No reply to anything: RRF prints an error for every frame, so don't try again until
; machine power is back (control-spindle.g).
if { var.noPower && !var.gotReply }
    set global.arborVFDSkipUntil[param.S] = { state.upTime + 10 }

; RPM = 120 * f / poles
var currentRPM = { var.currentFreq * 120 / var.numPoles }

; Check if frequency is stable (within 5% of target)
var targetFreq = { var.shouldRun ? var.newFreq : 0 }
var freqDiff = { abs(var.currentFreq - var.targetFreq) }
var freqStable = { var.freqDiff < (var.targetFreq * 0.05) || var.freqDiff < 0.5 }

; Save previous stability flag for stability change detection
set global.arborState[param.S][2] = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][4] : false }

; Update internal state
set global.arborState[param.S][1] = { var.commandChange }
set global.arborState[param.S][0][2] = { var.reportedDirection }

; Update public status variables
; Incomplete poll must not clear running/direction or M5 will skip 0x08 next tick.
if { var.haveStatusFrame }
    set global.arborVFDStatus[param.S][0] = { var.vfdRunning }
    set global.arborVFDStatus[param.S][1] = { var.vfdRunning ? var.reportedDirection : 0 }
set global.arborVFDStatus[param.S][2] = { var.currentFreq }
set global.arborVFDStatus[param.S][3] = { var.currentRPM }
set global.arborVFDStatus[param.S][4] = { var.freqStable }

; Calculate and update power information
; Load from uncapped estimate; display watts capped to nameplate.
if { global.arborState[param.S][0] != null }
    var powerFactor = { 0.8 }
    var ratedVoltage = { global.arborState[param.S][0][0][2] }
    var outputPower = { sqrt(3) * var.ratedVoltage * var.outputCurrent * var.powerFactor }

    var ratedPower = { global.arborState[param.S][0][0][0] * 1000 }
    var loadPercentage = { min((var.outputPower / var.ratedPower) * 100, 100) }
    if { var.ratedPower > 0 }
        set var.outputPower = { min(var.outputPower, var.ratedPower) }

    set global.arborVFDPower[param.S][0] = { var.outputPower }
    set global.arborVFDPower[param.S][1] = { var.loadPercentage }
