; arborctl-vars.g - Variables required for ArborCtl RS485 spindle control

; VFD catalog (display names / folder ids) lives in DWC arborctlApply.ts — not in OM (8KB).
; Type index in arborVFDConfig[n][0] selects the driver. Firmware uses a local id vector.
global arborModelDefaultAddress = { 1, 1, 10, 1, 1, 1 }
global arborModelDefaultBaudRateIndex = { 1, 1, 2, 1, 2, 1 }

; Return value for last M2600 or M2601 command
global arborRetVal = { null }

; Last successful UART device from uart-channel-probe.g (null = probe failed)
global arborProbeChannel = null

; Reserved overload threshold (%) for future spindle protection — not applied today.
; See doc/feed-protect-notes.md (no daemon M220 feed override).
global arborMaxLoad = 80

; Maximum number of retries for RS485 communication commands
global arborMaxRetries = 3

; Internal state structure - used by ArborCtl implementation only
; This structure contains internal data not meant for external use
; 0: VFD-specific data storage
; 1: Command change flag (true when command was just sent)
; 2: Previous stability flag (for detecting changes)
; 3: Min/max frequency limits from VFD
; 4: Error state (true when VFD has an error condition)
global arborState = { vector(limits.spindles, { null, false, false, null, false }) }

; True while a VFD error has been reported (control-spindle.g reports each error once)
global arborErrorReported = { vector(limits.spindles, false) }

; USER-FRIENDLY VARIABLES - indexed by spindle number
; These are public and intended for external script use

; Configuration variables - all in one vector
; [0]: VFD type index
; [1]: UART channel
; [2]: Modbus address
global arborVFDConfig = { vector(limits.spindles, null) }

; Motor specification variables - all in one vector
; [0]: power in kW, [1]: number of poles, [2]: rated voltage in V
; [3]: rated frequency in Hz, [4]: rated current in A, [5]: rated speed in RPM
global arborMotorSpec = { vector(limits.spindles, null) }

; Min/max spindle frequency (Hz) from wizard — used when PD parameter
; reads (function 0x01) are not supported by the VFD clone.
global arborWizardFreqLimits = { vector(limits.spindles, null) }

; Wizard accel/decel seconds {accel, decel}. Written to VFD ramp PDs on Apply
; (Huanyang PD014/PD015, Shihlin/Yalang acc/dec). Omit unset keys in user-vars.
global arborWizardRamp = { vector(limits.spindles, null) }

; Manual Modbus (experimental): per-spindle register map (11 integers). See
; doc/modbus-manual-experimental.md. Null until configured (DWC or user vars).
global arborModbusManualSpec = { vector(limits.spindles, null) }

; Last written frequency raw (UINT16) for manual Modbus when no readback register.
global arborModbusManualLastRaw = { vector(limits.spindles, null) }

; VFD status variables - all in one vector
; [0]: running status (bool), [1]: direction (0=stopped, 1=forward, -1=reverse)
; [2]: current frequency in Hz, [3]: current speed in RPM, [4]: stable at requested speed (bool)
global arborVFDStatus = { vector(limits.spindles, null) }

; VFD power variables - all in one vector
; [0]: current power consumption in watts, [1]: load as percentage of rated power
global arborVFDPower = { vector(limits.spindles, null) }

; Per-spindle comm health gate. true once a driver probe has succeeded;
; cleared by config.g while it sets the VFD up (so the daemon stops
; calling that spindle's control.g until the next successful probe).
; The Huanyang driver uses M260.4 which throws unrecoverable errors on
; timeout, so the daemon must not call it until this flag is set.
global arborVFDCommReady = { vector(limits.spindles, false) }

; Per-spindle "VFD isn't answering" flag. The H100 driver sets it when a status
; read gets no reply and clears it when the VFD answers again. Unlike the gate
; above it doesn't stop the daemon calling the driver, so the driver keeps
; trying and a stop still reaches the VFD once it answers.
global arborVFDCommLost = { vector(limits.spindles, false) }

; While a VFD isn't answering: uptime (ms) of the driver's next try.
global arborVFDRetryAt = { vector(limits.spindles, 0) }

; While a VFD isn't answering: uptime (ms) from which the driver says so in the
; console, null once it has. Later while machine power is off (H100, #36).
global arborVFDSayLostAt = { vector(limits.spindles, 0) }

; Per-spindle: uptime (s) until which control-spindle.g skips the driver, null = don't
; skip. The Huanyang, manual Modbus and Yalang drivers set it when the VFD doesn't answer
; with machine power and RRF's spindle off (#38, #39, #40).
global arborVFDSkipUntil = { vector(limits.spindles, null) }

; Per-spindle: a run command went to the VFD and no stop since (H100, Shihlin SL3).
; While it's set, the driver reads the VFD and sends stop when RRF's spindle is off,
; even if the last reading had the VFD stopped (#33).
global arborVFDRunSent = { vector(limits.spindles, false) }

; Driver lock: one control-spindle.g run at a time. null when free, else
; state.upTime * 16 + the holder's input channel. See control-spindle.g.
global arborCtlLock = null

; Runtime daemon gate. false pauses polling so DSF can replace numbered
; sys metas (M2604.g etc.) during plugin update. Do not persist false
; in arborctl-user-vars.g — reboot restores true from this default.
global arborctlDaemonEnabled = true