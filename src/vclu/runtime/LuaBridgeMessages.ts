/**
 * Main thread ↔ Lua worker protocol (TODO.md D2, 2.5). The worker owns the Lua VM and never waits
 * for the main thread except while it sleeps (__clu.loop / __clu.wait):
 * - main → worker: messages on a MessageChannel port, drained synchronously by __clu.loop with
 *   receiveMessageOnPort; after every post main bumps WAKE_COUNTER and Atomics.notify()s it;
 * - worker → main: parentPort.postMessage, never awaited;
 * - reload / halt: main stores the request in UNWIND_REQUEST; the VM's count hook polls it and
 *   unwinds the running script out of every pcall (firmware s_reload / s_halt).
 *
 * Message types are added with the services that need them (2.5 table).
 */
import type { MessagePort } from 'node:worker_threads';

/** Indices into the Int32Array over LuaRuntimeWorkerData.wakeWords. */
export const WAKE_COUNTER = 0;
export const UNWIND_REQUEST = 1;
export const WAKE_WORD_COUNT = 2;

/** Values of UNWIND_REQUEST. */
export const UnwindRequest = { none: 0, reload: 1, halt: 2 } as const;

/** Local CLU State (feature 2), firmware clu_lua_state_t. */
export const CluState = { starting: 0, ok: 1, emergency: 4 } as const;
export type CluStateValue = (typeof CluState)[keyof typeof CluState];

/** Firmware log levels (__clu.log, ESP_LOG). */
export const LogLevel = { error: 1, warning: 2, info: 3, debug: 4 } as const;
export type LogLevelValue = (typeof LogLevel)[keyof typeof LogLevel];

export interface LuaRuntimeSettings {
  /** Host directory of drive a:\ (MAIN.LUA, OM.LUA, USER.LUA, EMERGNCY.LUA, STORAGE.DAT). */
  aDriveDirectory: string;
  /** CLU serial number: __clu.sn and the default checkAlive(). */
  serialNumber: number;
  /** Local CLU FirmwareVersion (feature 17), firmware CLU_FW_VERSION. */
  firmwareVersion: string;
  /** Lua heap limit (firmware CLU_LUA_MEM_LIMIT_KB). */
  memoryLimitBytes: number;
  /** VirtualClock offset at start (persisted SetDateTime). */
  clockOffsetMilliseconds: number;
}

export interface LuaRuntimeWorkerData {
  settings: LuaRuntimeSettings;
  /** SharedArrayBuffer of WAKE_WORD_COUNT Int32 words. */
  wakeWords: SharedArrayBuffer;
  /** Receiving end of the main → worker channel (never started: read with receiveMessageOnPort). */
  commandPort: MessagePort;
}

/** Main → worker. */
export type HostToRuntimeMessage =
  /** One req: call (firmware clu_lua_call): UDP req:, health check, MCP eval. */
  | { type: 'luaCall'; callId: number; expression: string; fromAddress: string };

/** Worker → main. */
export type RuntimeToHostMessage =
  /** Answer of a luaCall: tostring of the first result, "nil" if none or on error. */
  | { type: 'luaResult'; callId: number; text: string }
  /** clientReport body for address:port (firmware cfg.report). */
  | { type: 'report'; address: string; port: number; body: string }
  /** tag "lua_script": __clu.log (print, logInfo, …); tag "lua": the runtime itself. */
  | { type: 'log'; level: LogLevelValue; tag: string; text: string }
  | { type: 'state'; cluState: CluStateValue }
  /** SetDateTime moved the virtual clock (firmware: settimeofday + RTC write-back). */
  | { type: 'clockSet'; offsetMilliseconds: number }
  /** The VM ended without a reload: os.exit() or a wasm trap (firmware: the CLU reboots). */
  | { type: 'restartRequested'; reason: string };
