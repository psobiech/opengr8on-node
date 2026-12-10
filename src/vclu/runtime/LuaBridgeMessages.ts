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
import type { LogLevelValue } from '../log/Logger.js';

/** Indices into the Int32Array over LuaRuntimeWorkerData.wakeWords. */
export const WAKE_COUNTER = 0;
export const UNWIND_REQUEST = 1;
export const WAKE_WORD_COUNT = 2;

/** Values of UNWIND_REQUEST. */
export const UnwindRequest = { none: 0, reload: 1, halt: 2 } as const;

/** Local CLU State (feature 2), firmware clu_lua_state_t. */
export const CluState = { starting: 0, ok: 1, emergency: 4 } as const;
export type CluStateValue = (typeof CluState)[keyof typeof CluState];

export { LogLevel, type LogLevelValue } from '../log/Logger.js';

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
  /** Lua boot loop across process restarts (firmware cfg.skip_main_script): first VM skips MAIN.LUA. */
  skipMainScript: boolean;
  /** CLU TimeZone (feature 23) at start, persisted (firmware NVS "clu_time" / "tz"). */
  timeZoneIndex: number;
}

export interface LuaRuntimeWorkerData {
  settings: LuaRuntimeSettings;
  /** SharedArrayBuffer of WAKE_WORD_COUNT Int32 words. */
  wakeWords: SharedArrayBuffer;
  /** Receiving end of the main → worker channel (never started: read with receiveMessageOnPort). */
  commandPort: MessagePort;
}

/** One req: call (firmware clu_lua_call): UDP req:, health check, MCP eval. */
export interface LuaCallMessage {
  type: 'luaCall';
  callId: number;
  expression: string;
  fromAddress: string;
}

/** Answer of a remoteCall (firmware clu_lua_post_remote → __remote_done); null: no answer / not sent. */
export interface RemoteResultMessage {
  type: 'remoteResult';
  remoteCallId: number;
  resultText: string | null;
}

/** Main → worker. */
export type HostToRuntimeMessage = LuaCallMessage | RemoteResultMessage;

/** Worker → main. */
export type RuntimeToHostMessage =
  /** Answer of a luaCall: tostring of the first result, "nil" if none or on error. */
  | { type: 'luaResult'; callId: number; text: string }
  /** clientReport body for address:port (firmware cfg.report). */
  | { type: 'report'; address: string; port: number; body: string }
  /**
   * A local CLU feature set from Lua (firmware cfg.clu_feature): time zone, NTP server, UseCloud,
   * DNS, … The string value is null for a non-string; numericValue as firmware feature_num.
   */
  | { type: 'cluFeature'; featureIndex: number; stringValue: string | null; numericValue: number }
  /** Lua call on another CLU (firmware cfg.remote); main answers with remoteResult. */
  | { type: 'remoteCall'; remoteCallId: number; ipAddress: string; script: string }
  /** tag "lua_script": __clu.log (print, logInfo, …); tag "lua": the runtime itself. */
  | { type: 'log'; level: LogLevelValue; tag: string; text: string }
  | { type: 'state'; cluState: CluStateValue }
  /** SetDateTime moved the virtual clock (firmware: settimeofday + RTC write-back). */
  | { type: 'clockSet'; offsetMilliseconds: number }
  /** The VM ended without a reload: os.exit() or a wasm trap (firmware: the CLU reboots). */
  | { type: 'restartRequested'; reason: string };
