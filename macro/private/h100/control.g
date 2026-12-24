; h100/control.g - H100 VFD implementation (standard Modbus RTU)
; FluidNC register map: FC5 coils for run/stop, FC6 for frequency, FC4 for readback.
; FC4 at 0x0000 also carries current/voltage/power (V1.8 input-register table).
;
; M2600 verifies with FC3 — do not use for FC5 coils or H100 FC6 set-Hz (0x0201).

if { !exists(param.A) }
    abort { "ArborCtl: No address specified!" }

if { !exists(param.C) }
    abort { "ArborCtl: No channel specified!" }

if { !exists(param.S) }
    abort { "ArborCtl: No spindle specified!" }

M98 P"arborctl/delay-for-command.g" S250

M98 P"arborctl/h100/settings.g"

; Not-responding state (arborctl-vars.g creates these; older installs until a restart)
if { !exists(global.arborVFDCommLost) }
    global arborVFDCommLost = { vector(limits.spindles, false) }
if { !exists(global.arborVFDRetryAt) }
    global arborVFDRetryAt = { vector(limits.spindles, 0) }
if { !exists(global.arborVFDSayLostAt) }
    global arborVFDSayLostAt = { vector(limits.spindles, 0) }
; Run sent and no stop since (#33; also from arborctl-vars.g, older installs as above)
if { !exists(global.arborVFDRunSent) }
    global arborVFDRunSent = { vector(limits.spindles, false) }

; FluidNC H100 map as literals (not OM globals). See settings.g comments.
; Coils 0x0049/4A/4B = 73/74/75; set Hz 0x0201=513; FC4 0x0000; F005=5; F011=11.

; Initialize motor data if needed
if { global.arborState[param.S][0] == null }
    set global.arborState[param.S][0] = { vector(10, null) }

; Initialize VFD Status objects if not already done. Running starts true (not
; known to be stopped), so the first pass reads the VFD and stops it if it is
; still running with RRF's spindle off, e.g. after a board restart.
if { global.arborVFDStatus[param.S] == null }
    set global.arborVFDStatus[param.S] = { vector(5, 0) }
    set global.arborVFDStatus[param.S][0] = true
    set global.arborVFDStatus[param.S][1] = 0
    set global.arborVFDStatus[param.S][2] = 0
    set global.arborVFDStatus[param.S][3] = 0
    set global.arborVFDStatus[param.S][4] = false

; Initialize VFD Power objects if not already done
if { global.arborVFDPower[param.S] == null }
    set global.arborVFDPower[param.S] = { vector(2, 0) }
    set global.arborVFDPower[param.S][0] = 0
    set global.arborVFDPower[param.S][1] = 0

; Load motor config + Hz limits once
if { global.arborState[param.S][3] == null }
    var motorCfg = { null }
    var maxHz = { null }
    var minHz = { null }

    if { exists(global.arborMotorSpec) && global.arborMotorSpec[param.S] != null }
        set var.motorCfg = { global.arborMotorSpec[param.S] }

    if { exists(global.arborWizardFreqLimits) && global.arborWizardFreqLimits[param.S] != null }
        set var.maxHz = { global.arborWizardFreqLimits[param.S][1] }
        set var.minHz = { global.arborWizardFreqLimits[param.S][0] }

    ; Prefer VFD F005 / F011 when readable (deci-Hz)
    M2601 E0 P{param.C} A{param.A} F3 R5 B1
    var rawMax = { global.arborRetVal }
    M2601 E0 P{param.C} A{param.A} F3 R11 B1
    var rawMin = { global.arborRetVal }

    if { var.rawMax != null && #var.rawMax == 1 && var.rawMax[0] > 0 }
        set var.maxHz = { var.rawMax[0] / 10 }
    if { var.rawMin != null && #var.rawMin == 1 }
        set var.minHz = { var.rawMin[0] / 10 }

    if { var.motorCfg == null || var.maxHz == null || var.minHz == null }
        if { exists(global.arborVFDCommReady) }
            set global.arborVFDCommReady[param.S] = false
        echo { "ArborCtl: H100 - Unable to load motor/Hz limits (run VFD config or set wizard values)." }
        M99

    echo { "ArborCtl: H100 Configuration: " }
    echo { "  Power=" ^ var.motorCfg[0] ^ "kW, Poles=" ^ var.motorCfg[1] ^ ", Voltage=" ^ var.motorCfg[2] ^ "V" }
    echo { "  Frequency=" ^ var.motorCfg[3] ^ "Hz, Current=" ^ var.motorCfg[4] ^ "A, Speed=" ^ var.motorCfg[5] ^ "RPM" }
    echo { "  Max Hz=" ^ var.maxHz ^ ", Min Hz=" ^ var.minHz }

    set global.arborState[param.S][0] = { var.motorCfg }
    set global.arborState[param.S][3] = { var.maxHz, var.minHz }

var shouldRun = { (spindles[param.S].state == "forward" || spindles[param.S].state == "reverse") && spindles[param.S].active > 0 }
var wasRunning = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][0] : false }
var commLost = { global.arborVFDCommLost[param.S] }
var nowMs = { state.upTime * 1000 + state.msUpTime }
; Run was sent and no stop since. The status says stopped until the VFD shows output,
; so without this an M5 before the next pass would skip the stop (#33).
var runSent = { global.arborVFDRunSent[param.S] }
; Machine power off (RRF's power output, M80 / M81). The VFD normally has no power
; then either, so no reply is expected (#36).
var powerOff = { state.atxPowerPort != null && state.atxPower != true }

if { !var.shouldRun && !var.wasRunning && !var.runSent && !var.commLost }
    M99

; While the VFD isn't answering, failed reads take time and log errors on some RRF
; versions, so with RRF's spindle off try only when arborVFDRetryAt is due (see the
; no-reply branch).
if { var.commLost && !var.shouldRun && var.nowMs < global.arborVFDRetryAt[param.S] }
    M99

; FC4 monitor at 0x0000. FluidNC uses B2 (Hz + set Hz). Wider counts often
; fail on clones and spam empty "Error: M261.1:" (RRF logs every failed read).
; Default/latch B2; load uses supplemental F4 R2 B4 below when needed.
var fc4Try = { global.h100Fc4Count[param.S] }
M2601 E0 P{param.C} A{param.A} F4 R0 B{var.fc4Try}
var freqWords = { global.arborRetVal }
if { (var.freqWords == null || #var.freqWords < 1) && var.fc4Try != 2 }
    set global.h100Fc4Count[param.S] = 2
    M2601 E0 P{param.C} A{param.A} F4 R0 B2
    set var.freqWords = { global.arborRetVal }

if { var.freqWords == null || #var.freqWords < 1 }
    ; No reply. Keep the comms gate (arborVFDCommReady) open: closing it would stop
    ; every later pass, stop commands included, until a restart. Keep trying
    ; instead, and keep arborVFDStatus[S][0] at its last value: if the VFD was
    ; running it may still be.
    set global.arborVFDCommLost[param.S] = true
    ; Say so once (arborVFDSayLostAt is null from then on): at once if the spindle
    ; should run, else not while machine power is off, and not in the first 10 s after
    ; it comes on, while the VFD starts.
    if { global.arborVFDSayLostAt[param.S] != null }
        if { var.powerOff && !var.shouldRun }
            set global.arborVFDSayLostAt[param.S] = { var.nowMs + 10000 }
        elif { var.shouldRun || var.nowMs >= global.arborVFDSayLostAt[param.S] }
            echo { "ArborCtl: H100 (spindle " ^ param.S ^ ") isn''t responding." }
            set global.arborVFDSayLostAt[param.S] = null
    set global.arborVFDRetryAt[param.S] = { var.nowMs + (var.wasRunning ? 2000 : 10000) }
    set global.arborVFDStatus[param.S][4] = false
    set global.arborVFDPower[param.S][0] = 0
    set global.arborVFDPower[param.S][1] = 0
    set global.arborState[param.S][1] = false
    set global.arborState[param.S][2] = false
    ; A spindle that should run can't be controlled: error (control-spindle.g
    ; pauses a running job).
    set global.arborState[param.S][4] = { var.shouldRun }
    ; With RRF's spindle off, send stop anyway: the VFD may hear it even if its replies
    ; are lost. RRF prints an error for every write that gets no reply, so (#36):
    ; - it may be running (run sent, or output at the last reading): on every try, but
    ;   only the first with machine power off;
    ; - not known, as nothing was read since the start: once, or not at all with
    ;   machine power off.
    ; The reads go on either way, and a VFD that answers and is running is stopped below.
    var mayRun = { var.runSent || global.arborVFDStatus[param.S][2] > 0 }
    var firstMiss = { !var.commLost }
    if { !var.shouldRun && (var.powerOff ? (var.mayRun && var.firstMiss) : (var.mayRun || var.firstMiss)) }
        M98 P"arborctl/delay-for-command.g"
        M260.1 P{param.C} A{param.A} F5 R75 B{1,}
    M99

if { var.commLost }
    if { global.arborVFDSayLostAt[param.S] == null }
        echo { "ArborCtl: H100 (spindle " ^ param.S ^ ") is responding again." }
    set global.arborVFDSayLostAt[param.S] = 0
    set global.arborVFDCommLost[param.S] = false

var vfdOutputDeciHz = { var.freqWords[0] }
var vfdSetDeciHz = { #var.freqWords > 1 ? var.freqWords[1] : var.freqWords[0] }
var currentFrequency = { var.vfdOutputDeciHz / 10 }
var vfdRunning = { var.vfdOutputDeciHz > 0 }
var lastDir = { global.arborVFDStatus[param.S][1] }
var vfdForward = { var.vfdRunning && var.lastDir == 1 }
var vfdReverse = { var.vfdRunning && var.lastDir == -1 }

var commandChange = false
var numPoles = { global.arborState[param.S][0][1] }
var maxFreq = { global.arborState[param.S][3][0] }
var minFreq = { global.arborState[param.S][3][1] }

; Stop as early as possible: when the VFD shows output, or run was sent since the
; last stop, as the VFD may not show output yet.
var stopSent = false
if { !var.shouldRun && (var.vfdRunning || var.runSent) }
    M98 P"arborctl/delay-for-command.g"
    M260.1 P{param.C} A{param.A} F5 R75 B{1,}
    M98 P"arborctl/delay-for-command.g"
    M260.1 P{param.C} A{param.A} F6 R513 B{0,}
    set var.commandChange = true
    set var.stopSent = true
    set global.arborVFDRunSent[param.S] = false
    ; Status [0] stays true (and stop is sent again each pass) until a reading
    ; after this stop shows 0 Hz: the spindle may still be slowing down, or the
    ; VFD may not have shown output for the run command yet.
    set var.lastDir = 0
elif { var.shouldRun }
    ; f = |RPM| * poles / 120 ; store as deci-Hz
    var cmdRpm = { abs(spindles[param.S].active) }
    var targetHz = { min(var.maxFreq, max(var.minFreq, (var.cmdRpm * var.numPoles) / 120)) }
    var newFreq = { ceil(var.targetHz) * 10 }

    if { var.vfdSetDeciHz != var.newFreq }
        echo { "ArborCtl: Setting spindle " ^ param.S ^ " to " ^ var.targetHz ^ " Hz" }
        echo { "ArborCtl: poles=" ^ var.numPoles ^ " cmdRPM=" ^ var.cmdRpm }
        ; FC6 only — M2600 FC3 verify of 0x0201 fails on H100 (write-focused reg).
        M260.1 P{param.C} A{param.A} F6 R513 B{var.newFreq,}
        set var.commandChange = true

    ; vfdRunning stays as read: until the VFD reports output, it isn't running. A
    ; VFD that doesn't start (a fault, no mains) must not look running, or M3.9
    ; carries on and the job cuts with the spindle stopped. Run is sent again
    ; each pass until it does start.
    if { spindles[param.S].state == "forward" && (!var.vfdRunning || !var.vfdForward) }
        M98 P"arborctl/delay-for-command.g"
        M260.1 P{param.C} A{param.A} F5 R73 B{1,}
        set var.commandChange = true
        set var.lastDir = 1
        set global.arborVFDRunSent[param.S] = true
    elif { spindles[param.S].state == "reverse" && (!var.vfdRunning || !var.vfdReverse) }
        M98 P"arborctl/delay-for-command.g"
        M260.1 P{param.C} A{param.A} F5 R74 B{1,}
        set var.commandChange = true
        set var.lastDir = -1
        set global.arborVFDRunSent[param.S] = true

; RPM = 120 * f / poles
var currentRPM = { var.currentFrequency * 120 / var.numPoles }
var stableHz = { abs(spindles[param.S].active) * var.numPoles / 120 }
var isStable = { var.shouldRun && var.vfdRunning && abs(var.currentFrequency - var.stableHz) < 1.0 }

set global.arborState[param.S][2] = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][4] : false }
set global.arborState[param.S][1] = { var.commandChange }
set global.arborState[param.S][4] = false
; 000A current fault (word 10) — pause-on-error like Shihlin/Yalang
if { #var.freqWords >= 11 && var.freqWords[10] > 0 }
    set global.arborState[param.S][4] = true

set global.arborVFDStatus[param.S][0] = { var.vfdRunning || var.stopSent }
set global.arborVFDStatus[param.S][1] = { var.vfdRunning ? var.lastDir : 0 }
set global.arborVFDStatus[param.S][2] = { var.currentFrequency }
set global.arborVFDStatus[param.S][3] = { var.currentRPM }
set global.arborVFDStatus[param.S][4] = { var.isStable }

; Load from FC4 current (0.1 A) / AC V (0.1 V); native 000C power if plausible.
; Two-word FC4 (FluidNC) needs supplemental F4 R2 B4 for current when running.
var loadWords = { null }
var haveLoadData = { #var.freqWords >= 3 }
if { !var.haveLoadData && var.vfdRunning && #var.freqWords == 2 }
    M2601 E0 P{param.C} A{param.A} F4 R2 B4
    set var.loadWords = { global.arborRetVal }
    if { var.loadWords != null && #var.loadWords >= 1 }
        set var.haveLoadData = { true }
set global.arborVFDPower[param.S][0] = 0
set global.arborVFDPower[param.S][1] = 0
if { var.vfdRunning && var.haveLoadData }
    var outputCurrent = { 0 }
    if { #var.freqWords >= 3 }
        set var.outputCurrent = { var.freqWords[2] / 10 }
    elif { var.loadWords != null && #var.loadWords >= 1 }
        set var.outputCurrent = { var.loadWords[0] / 10 }
    var acVoltage = { global.arborState[param.S][0][2] }
    if { #var.freqWords >= 6 && var.freqWords[5] > 0 }
        set var.acVoltage = { var.freqWords[5] / 10 }
    elif { var.loadWords != null && #var.loadWords >= 4 && var.loadWords[3] > 0 }
        set var.acVoltage = { var.loadWords[3] / 10 }
    var ratedW = { global.arborState[param.S][0][0] * 1000 }
    var ratedA = { global.arborState[param.S][0][4] }
    var pwrWatts = { sqrt(3) * var.acVoltage * var.outputCurrent * 0.8 }
    if { #var.freqWords >= 13 && var.freqWords[12] > 0 && var.pwrWatts > 0 }
        var nPwr = { var.freqWords[12] * 100 }
        if { var.nPwr > var.ratedW * 2 }
            set var.nPwr = { var.freqWords[12] }
        var nLo = { var.pwrWatts * 0.25 }
        var nHi = { var.ratedW }
        var nativeOk = { var.nPwr >= var.nLo && var.nPwr <= var.nHi }
        if { var.nativeOk }
            set var.pwrWatts = { var.nPwr }
    ; Watts = capped electrical estimate; load % = I / rated A (cutting load).
    if { var.ratedW > 0 && var.pwrWatts > 0 }
        set var.pwrWatts = { min(var.pwrWatts, var.ratedW) }
    if { var.outputCurrent > 0 && var.ratedA > 0 }
        var loadPct = { min((var.outputCurrent / var.ratedA) * 100, 100) }
        set global.arborVFDPower[param.S][1] = { var.loadPct }
    if { var.pwrWatts > 0 }
        set global.arborVFDPower[param.S][0] = { var.pwrWatts }
