; shihlin-sl3/control.g - Shihlin SL3 VFD implementation
; This file implements specific commands for the Shihlin SL3 VFD

if { !exists(param.A) }
    abort { "ArborCtl: No address specified!" }

if { !exists(param.C) }
    abort { "ArborCtl: No channel specified!" }

if { !exists(param.S) }
    abort { "ArborCtl: No spindle specified!" }

; Space RS485 frames (Huanyang-class pacing for Modbus RTU)
M98 P"arborctl/delay-for-command.g" S250

var motorAddr    = 10501
var limitsAddr   = 10100
var freqConvAddr = 10008
var statusAddr   = 4097
var freqAddr     = 4098
var powerAddr    = 4123
var errorAddr    = 4103

var shouldRun = { (spindles[param.S].state == "forward" || spindles[param.S].state == "reverse") && spindles[param.S].active > 0 }
var wasRunning = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][0] : false }

; Run was sent and no stop since (arborctl-vars.g creates it; older installs until a
; restart). The status says stopped until the VFD reports running, so without this
; an M5 before the next pass would skip the stop (#33).
if { !exists(global.arborVFDRunSent) }
    global arborVFDRunSent = { vector(limits.spindles, false) }
var runSent = { global.arborVFDRunSent[param.S] }

if { !var.shouldRun && !var.wasRunning && !var.runSent }
    ; Spindle should not be running and wasn't running last iteration - skip rest of control
    M99

; Gather Motor Configuration from VFD if not already loaded
if { global.arborState[param.S][0] == null }
    ; 0 = Motor Rated Power, 1 = Motor Poles, 2 = Motor Rated Voltage,
    ; 3 = Motor Rated Frequency, 4 = Motor Rated Current, 5 = Motor Rotation Speed
    M2601 E0 P{param.C} A{param.A} F3 R{var.motorAddr} B6
    var motorCfg = { global.arborRetVal }

    ; 0 = Max Frequency, 1 = Min Frequency
    M2601 E0 P{param.C} A{param.A} F3 R{var.limitsAddr} B2
    var spindleLimits = { global.arborRetVal }

    ; 0 = Frequency Conversion Factor
    M2601 E0 P{param.C} A{param.A} F3 R{var.freqConvAddr} B1
    var freqConv = { global.arborRetVal }

    if { var.motorCfg == null || var.spindleLimits == null || var.freqConv == null }
        echo { "Unable to load necessary data from VFD for spindle control!"}
        M99

    set var.motorCfg[0]      = { var.motorCfg[0] * 10 * 0.75 } ; Cos phi = 0.75
    set var.motorCfg[3]      = { var.motorCfg[3] / 100 }
    set var.motorCfg[4]      = { var.motorCfg[4] / 100 }
    set var.motorCfg[5]      = { var.motorCfg[5] * 10 }
    set var.spindleLimits[0] = { ceil(var.spindleLimits[0] / 100) }
    set var.spindleLimits[1] = { floor(var.spindleLimits[1] / 100) }

    ; Frequency register units per Hz (#29). 00-08 (P.37) is the speed at 60 Hz. When
    ; it's set, the frequency registers (set and output) are in those speed units, so
    ; 00-08 / 60 per Hz; when it's 0, they're in 0.01 Hz.
    if { var.freqConv[0] == 0 }
        echo { "ArborCtl: Shihlin-SL3 - 00-08 is 0, using 0.01 Hz frequency units" }
        set var.freqConv = { vector(1, 100) }
    else
        set var.freqConv[0] = { var.freqConv[0] / 60 }

    echo { "ArborCTL Shihlin SL3 Configuration: "}
    echo { "  Power=" ^ var.motorCfg[0] ^ "W, Poles=" ^ var.motorCfg[1] ^ ", Voltage=" ^ var.motorCfg[2] ^ "V" }
    echo { "  Frequency=" ^ var.motorCfg[3] ^ "Hz, Current=" ^ var.motorCfg[4] ^ "A, Speed=" ^ var.motorCfg[5] ^ "RPM" }
    echo { "  Max Speed=" ^ var.spindleLimits[0] ^ ", Min Speed=" ^ var.spindleLimits[1] ^ " SpeedFactor=" ^ var.freqConv[0] }

    ; Store VFD-specific configuration in internal state
    set global.arborState[param.S][0] = { var.motorCfg, var.freqConv }
    set global.arborState[param.S][3] = { var.spindleLimits }

; Read status bits, frequency, output data
; 0 = Status (H1001), 1 = Req Freq, 2 = Output Freq, 3 = Output Current,
; 4 = Output Voltage, 5 = Error 1 (H1006), 6 = Alarm codes (H1007, latest in the low byte)
M2601 E0 P{param.C} A{param.A} F3 R{var.statusAddr} B7
var spindleState = { global.arborRetVal }

; Read output power
M2601 E0 P{param.C} A{param.A} F3 R{var.powerAddr} B1
var spindlePower = { global.arborRetVal }

; Make sure we have all the data we need.
; If not, force a stop and abort.
if { var.spindleState == null }
    M2600 E0 P{param.C} A{param.A} F6 R{var.statusAddr} B{0,}
    M2600 E0 P{param.C} A{param.A} F6 R{var.freqAddr} B{0,}
    M5
    abort { "ArborCtl: Failed to read spindle state!" }

; Status b7: an alarm stopped the VFD (e.g. OPT, code 160: communication). Say so
; once; the flag stays set while the alarm does, and control-spindle.g reports it (#30).
if { mod(floor(var.spindleState[0] / 128), 2) == 1 }
    if { !global.arborState[param.S][4] }
        echo { "ArborCtl: Shihlin-SL3 - VFD alarm, code " ^ mod(var.spindleState[6], 256) ^ ". Clear it on the VFD." }
    set global.arborState[param.S][4] = true
    M99

; Check for VFD errors
if { var.spindleState[5] > 0 }
    if { !global.arborState[param.S][4] }
        echo { "ArborCtl: VFD Error detected. Code=" ^ var.spindleState[5] }
    set global.arborState[param.S][4] = true
    M99

; Extract status bits from spindleState using modulo and division
; Bit 0: Running (0=stopped, 1=running)
; Bit 1: Forward (1=forward)
; Bit 2: Reverse (1=reverse)
; Bit 3: Speed reached (0=not reached, 1=reached)
var vfdRunning = { mod(var.spindleState[0], 2) == 1 }
var vfdForward = { mod(floor(var.spindleState[0] / 2), 2) == 1 }
var vfdReverse = { mod(floor(var.spindleState[0] / 4), 2) == 1 }
var vfdSpeedReached = { mod(floor(var.spindleState[0] / 8), 2) == 1 }
var vfdInputFreq = { var.spindleState[1] }
var vfdOutputFreq = { var.spindleState[2] }

; Calculate power consumption
if { var.spindlePower == null }
    set var.spindlePower = { var.spindleState[3] * var.spindleState[4] }
else
    set var.spindlePower = { var.spindlePower[0] * 10 }

; Check for invalid spindle state and call emergency stop on the VFD
if { (var.vfdRunning && !var.vfdForward && !var.vfdReverse) || (!var.vfdRunning && (var.vfdForward || var.vfdReverse)) }
    M2600 E0 P{param.C} A{param.A} F6 R{var.statusAddr} B{128,}
    echo { "ArborCtl: Invalid spindle state detected - emergency VFD stop issued!" }
    M112

; Stop spindle as early as possible if it should not be running: when the VFD
; reports running, or run was sent since the last stop, as it may not report it yet.
var stopSent = false
if { !var.shouldRun && (var.vfdRunning || var.runSent) }
    echo { "ArborCtl: Stopping spindle " ^ param.S }
    ; Stop spindle - Command 0 = Stop
    M2600 E0 P{param.C} A{param.A} F6 R{var.statusAddr} B{0,}
    ; Set frequency to 0
    M2600 E0 P{param.C} A{param.A} F6 R{var.freqAddr} B{0,}

    set global.arborState[param.S][1] = { true }
    ; Reported running until a reading after this stop shows it stopped.
    set var.stopSent = true
    set global.arborVFDRunSent[param.S] = false
elif { var.shouldRun }
    ; Calculate the frequency to set based on the rpm requested,
    ; the max and min frequencies, the number of poles
    ; and the conversion factor.
    ; The conversion factor is the frequency registers' units per Hz (see above).
    var numPoles   = { global.arborState[param.S][0][0][1] }
    var convFactor = { global.arborState[param.S][0][1][0] }
    var maxFreq    = { global.arborState[param.S][3][0] }
    var minFreq    = { global.arborState[param.S][3][1] }

    ; f = |RPM| * poles / 120, then scale to the VFD register with convFactor.
    ; Do not special-case convFactor==60 (that skipped Hz math on 2-pole).
    var cmdRpm = { abs(spindles[param.S].active) }
    var freqT = { (var.cmdRpm * var.numPoles) / 120 }
    var freqL = { min(var.maxFreq, max(var.minFreq, var.freqT)) }
    var newFreq = { ceil(var.freqL * var.convFactor) }

    ; Set input frequency if it doesn't match the RRF value
    if { var.vfdInputFreq != var.newFreq }
        echo { "ArborCtl: Setting spindle " ^ param.S ^ " to " ^ var.freqL ^ " Hz" }
        echo { "ArborCtl: poles=" ^ var.numPoles ^ " cmdRPM=" ^ var.cmdRpm }
        M2600 E0 P{param.C} A{param.A} F6 R{var.freqAddr} B{var.newFreq,}
        set global.arborState[param.S][1] = { true }

    ; Set spindle direction forward if needed
    if { spindles[param.S].state == "forward" && (!var.vfdRunning || !var.vfdForward) }
        M2600 E0 P{param.C} A{param.A} F6 R{var.statusAddr} B{2,}
        set global.arborState[param.S][1] = { true }
        set global.arborVFDRunSent[param.S] = true

    ; Set spindle direction reverse if needed
    elif { spindles[param.S].state == "reverse" && (!var.vfdRunning || !var.vfdReverse) }
        M2600 E0 P{param.C} A{param.A} F6 R{var.statusAddr} B{4,}
        set global.arborState[param.S][1] = { true }
        set global.arborVFDRunSent[param.S] = true

; RPM = 120 * f / poles
var currentFrequency = { var.vfdOutputFreq / global.arborState[param.S][0][1][0] }
var currentRPM       = { var.currentFrequency * 120 / global.arborState[param.S][0][0][1] }
var isStable         = { var.vfdRunning && var.vfdSpeedReached }

; Save previous stability flag for stability change detection
set global.arborState[param.S][2] = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][4] : false }

; Update internal state
set global.arborState[param.S][4] = { var.spindleState[5] > 0 }

; Update public status variables
; Set or initialize VFD status array
if { global.arborVFDStatus[param.S] == null }
    set global.arborVFDStatus[param.S] = { vector(5, 0) }

set global.arborVFDStatus[param.S][0] = { var.vfdRunning || var.stopSent }
set global.arborVFDStatus[param.S][1] = { var.vfdRunning ? (var.vfdReverse ? -1 : 1) : 0 }
set global.arborVFDStatus[param.S][2] = { var.currentFrequency }
set global.arborVFDStatus[param.S][3] = { var.currentRPM }
set global.arborVFDStatus[param.S][4] = { var.isStable }

; Set or initialize VFD power array
if { global.arborVFDPower[param.S] == null }
    set global.arborVFDPower[param.S] = { vector(2, 0) }

set global.arborVFDPower[param.S][0] = { var.spindlePower }

; Calculate and update load percentage if motor power is known
; Motor power (arborState[][0][0][0]) and output power are both in W (#31).
if { global.arborMotorSpec[param.S] != null && global.arborState[param.S][0][0][0] > 0 }
    var loadPercent = { var.spindlePower / global.arborState[param.S][0][0][0] * 100 }
    set global.arborVFDPower[param.S][1] = { var.loadPercent }
