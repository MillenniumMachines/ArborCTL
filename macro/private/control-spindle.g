; control-spindle.g - ArborCtl spindle control file
; This file runs the appropriate VFD control file and handles spindle stability monitoring for one spindle.

if { !exists(param.S) || param.S < 0 || param.S >= limits.spindles || spindles[param.S] == null || spindles[param.S].state == "unconfigured" }
    echo "ArborCtl: No spindle specified."
    M99

if { !exists(global.arborctlLdd) || !global.arborctlLdd || !exists(global.arborVFDConfig) || global.arborVFDConfig == null }
    echo "ArborCtl: Invalid state"
    M99

; Ensure VFD is configured for this spindle
if { global.arborVFDConfig[param.S] == null }
    echo "ArborCtl: No spindle set up."
    M99

var spindleModel   = { global.arborVFDConfig[param.S][0] }
var spindleChannel = { global.arborVFDConfig[param.S][1] }
var spindleAddr    = { global.arborVFDConfig[param.S][2] }

if { var.spindleModel == null || var.spindleChannel == null || var.spindleAddr == null }
    echo { "ArborCtl: Incomplete VFD config for spindle " ^ param.S ^ "." }
    M99

; Driver folder ids (local; not global OM). Index must match arborctlApply.ts.
var nxtIds = { "shihlin-sl3", "huanyang-hy02d223b", "yalang-yl620a", "modbus-manual-experimental", "th-servo", "h100" }
if { var.spindleModel < 0 || var.spindleModel >= #var.nxtIds }
    echo { "ArborCtl: Unknown VFD type index " ^ var.spindleModel ^ " for spindle " ^ param.S ^ "." }
    M99
var modelFile = { "arborctl/" ^ var.nxtIds[var.spindleModel] ^ "/control.g" }

; Skip communication if the VFD has not been probed successfully.
; M260.4 (Huanyang) throws unrecoverable errors on timeout, so we
; must not call the driver until communication is known to work.
if { exists(global.arborVFDCommReady) && !global.arborVFDCommReady[param.S] }
    M99

; One driver run at a time. The daemon, G4.9 and older nxt M3.9 / M5.9 all call
; this file, and RRF runs channels a line at a time in turn. Two runs at once
; share arborRetVal and the status globals, so one can clear the other's Modbus
; reply, which looks like a VFD that stopped answering. The lock is taken in a
; single set, so two channels can't both find it free. Its value is
; state.upTime * 16 + input channel. A lock held for more than 10 s is taken
; over (its holder was cancelled or aborted). A caller that finds it held skips
; this run: the holder or the next daemon pass does the work.
if { !exists(global.arborCtlLock) }
    global arborCtlLock = null
set global.arborCtlLock = { (global.arborCtlLock == null || state.upTime * 16 - global.arborCtlLock > 160) ? state.upTime * 16 + state.thisInput : global.arborCtlLock }
if { mod(global.arborCtlLock, 16) != state.thisInput }
    M99

; With machine power off (RRF's power output, M80 / M81), the VFD normally has no power
; either. When it doesn't answer then, and RRF's spindle is off, the Huanyang, manual
; Modbus and Yalang drivers set arborVFDSkipUntil: every further try would print errors
; or messages again (#38, #39, #40). Skip the driver until machine power has been on for
; 10 s, so the VFD has started, or until the spindle should run.
if { !exists(global.arborVFDSkipUntil) }
    global arborVFDSkipUntil = { vector(limits.spindles, null) }
if { global.arborVFDSkipUntil[param.S] != null }
    var shouldRun = { (spindles[param.S].state == "forward" || spindles[param.S].state == "reverse") && spindles[param.S].active > 0 }
    if { !var.shouldRun && state.atxPowerPort != null && state.atxPower != true }
        set global.arborVFDSkipUntil[param.S] = { state.upTime + 10 }
    if { !var.shouldRun && state.upTime < global.arborVFDSkipUntil[param.S] }
        set global.arborCtlLock = null
        M99
    set global.arborVFDSkipUntil[param.S] = null

; Run the appropriate VFD control file for the given spindle
M98 P{var.modelFile} S{param.S} C{var.spindleChannel} A{var.spindleAddr}

; Free the lock before anything below can pause the job.
set global.arborCtlLock = null

; Check for unexpected spindle instability
; This happens when:
; 1. The spindle was stable (from last iteration)
; 2. The spindle is now unstable
; 3. No command change was issued
; 4. There's a job running

var vfdRunning    = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][0] : false }
var errorDetected = { global.arborState[param.S][4] }
var wasStable     = { global.arborState[param.S][2] }
var isStable      = { global.arborVFDStatus[param.S] != null ? global.arborVFDStatus[param.S][4] : false }
var commandChange = { global.arborState[param.S][1] }
var jobRunning    = { job.file.fileName != null && !(state.status == "resuming" || state.status == "pausing" || state.status == "paused") }

; Report a VFD error, and pause the job for it, once: the driver keeps the error flag
; set while the error lasts, which can be every pass until the VFD is reset (#30).
if { !exists(global.arborErrorReported) }
    global arborErrorReported = { vector(limits.spindles, false) }
var newError = { var.errorDetected && !global.arborErrorReported[param.S] }
set global.arborErrorReported[param.S] = { var.errorDetected }

; Check for unexpected instability
if { (var.wasStable && !var.isStable && !var.commandChange) || var.newError }
    ; Unexpected instability detected - pause job
    echo { "ArborCtl: Spindle " ^ param.S ^ " became unstable!" }
    echo { "ArborCtl: VFD Running=" ^ var.vfdRunning ^ " WasStable=" ^ var.wasStable ^ " IsStable=" ^ var.isStable ^ " CommandChange=" ^ var.commandChange ^ " ErrorDetected=" ^ var.errorDetected }
    if { var.jobRunning }
        echo { "ArborCtl: Pausing job" }
        M25 ; Pause any running job
    
    M99

; Spindle load telemetry only — no automatic feed override (see doc/feed-protect-notes.md).
