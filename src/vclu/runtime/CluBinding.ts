/**
 * The __clu table of one VM (port of components/clu_lua/clu_lua.c l_* functions): the boundary
 * the firmware's prelude.lua / objects.lua call. Runs in the Lua worker, synchronously; nothing
 * here waits for the main thread except __clu.loop / __clu.wait, which sleep on the wake words.
 *
 * Not yet bound (TODO.md 2.3 CluBinding): sys_*, tfbus_module, local_channels, mqtt_*, http_*,
 * satel_*, ms_*, await, and the extension chunks (http.lua, mqtt.lua, mysensors.lua) that use them.
 */
import type { LuaEncodable, LuaValue } from './lua-wasm/LuaValueCodec.js';
import { LuaObjectDescriptor, LuaTable } from './lua-wasm/LuaValueCodec.js';
import type { LuaVm } from './lua-wasm/LuaVm.js';
import type {
  CluStateValue, LogLevelValue, LuaCallMessage, LuaRuntimeSettings, RemoteResultMessage, RuntimeToHostMessage,
} from './LuaBridgeMessages.js';
import { CluState, LogLevel } from './LuaBridgeMessages.js';
import { LocalCluClass } from './LocalCluClass.js';

/** Firmware LOOP_WAIT_MS: SYSTEM.Loop waits this long for the first req: call. */
const LOOP_WAIT_MS = 10;
/** Firmware REQS_PER_LOOP. */
const CALLS_PER_LOOP = 8;
const SCRIPT_LOG_TAG = 'lua_script';
const RUNTIME_LOG_TAG = 'lua';

/**
 * Lua-side part of the binding, run before the prelude.
 * - __clu.log formats its arguments with tostring (firmware luaL_tolstring), so functions and
 *   tables are logged, not rejected by the value codec.
 * - __clu.loop: after the req: calls, the remote CLU results go to __remote_done, each under its
 *   own pcall (firmware l_loop → drain_events → remote_done_p). The host cannot call into Lua, so
 *   this part of l_loop is Lua.
 * - __clu.get: the local CLU's (class 0) Date 5, Time 6, Day … Minute 7–12 (firmware clu0_get with
 *   localtime_r): the CLU zone is evaluated inside the VM (clu_tz.c), so they come from os.date.
 */
const BINDING_CHUNK = `
local log_text, take_remote_result, serve_calls = __clu.log_text, __clu.take_remote_result, __clu.loop
local select, tostring, concat, pcall = select, tostring, table.concat, pcall
__clu.log_text, __clu.take_remote_result = nil, nil
function __clu.log(level, ...)
  local parts = {}
  for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
  log_text(level, concat(parts, "\\t"))
end
local get_host, os_date = __clu.get, os.date
local LOCAL_TIME_FIELDS = { [7] = "day", [8] = "month", [9] = "year", [11] = "hour", [12] = "min" }
function __clu.get(object, index)
  if object._class == 0 and type(index) == "number" and index >= 5 and index <= 12 then
    if index == 5 then return true, os_date("%Y-%m-%d") end
    if index == 6 then return true, os_date("%H:%M:%S") end
    local local_time = os_date("*t")
    if index == 10 then return true, local_time.wday == 1 and 7 or local_time.wday - 1 end -- ISO weekday
    return true, local_time[LOCAL_TIME_FIELDS[index]]
  end
  return get_host(object, index)
end
function __clu.loop()
  serve_calls()
  for remote_call_id, result_text in take_remote_result do
    local ok, err = pcall(__remote_done, remote_call_id, result_text)
    if not ok then log_text(2, "remote result " .. remote_call_id .. ": " .. tostring(err)) end
  end
end
`;

/** What the binding needs from the Lua worker (LuaRuntime.worker.ts). */
export interface CluRuntime {
  readonly settings: LuaRuntimeSettings;
  /** The VM runs EMERGNCY.LUA (or none) after MAIN.LUA failed. */
  readonly emergency: boolean;
  cluState: CluStateValue;
  /** Seconds since this VM lifetime started (firmware s_boot_us: reset by a reload). */
  uptimeSeconds(): number;
  /** Monotonic milliseconds (__clu.millis, the VM's time limits). */
  monotonicMilliseconds(): number;
  /** Virtual wall clock, seconds since the epoch (os.time). */
  wallSeconds(): number;
  setWallSeconds(epochSeconds: number): void;
  post(message: RuntimeToHostMessage): void;
  isUnwindRequested(): boolean;
  /** Next req: call from main, waiting up to @p timeoutMs for one. */
  receiveLuaCall(timeoutMs: number): LuaCallMessage | undefined;
  /** Hand a remote CLU call to main (firmware cfg.remote): its id, undefined when not sent. */
  sendRemoteCall(ipAddress: string, script: string): number | undefined;
  /** Oldest remote call result received and not yet given to Lua. */
  takeRemoteResult(): RemoteResultMessage | undefined;
  /** CLU TimeZone (feature 23): os.date and the date / time features follow it (firmware clu_time_set_zone). */
  setTimeZone(timeZoneIndex: number): void;
  /** Sleep; returns early on an unwind request. */
  sleep(milliseconds: number): void;
}

/**
 * Class hooks (firmware clu_class_ops_t). get: [handled, value]; set: handled; execute: results,
 * or undefined when the method is not implemented.
 */
export interface ClassHooks {
  get?(object: LuaObjectDescriptor, featureIndex: number): [boolean, LuaEncodable?];
  set?(object: LuaObjectDescriptor, featureIndex: number, value: LuaValue): boolean;
  execute?(object: LuaObjectDescriptor, methodIndex: number, methodArguments: LuaValue[]): LuaEncodable[] | undefined;
}

/** Register __clu on a fresh VM; the caller then runs the prelude and objects.lua. */
export function installCluBinding(vm: LuaVm, runtime: CluRuntime, rootPath: string): void {
  const classHooks = new Map<number, ClassHooks>([[0, new LocalCluClass(runtime)]]);
  const log = (level: LogLevelValue, tag: string, text: string): void => {
    // While unwinding, the firmware's reload hook raises before Lua could log ("loop: reload").
    if (!runtime.isUnwindRequested()) runtime.post({ type: 'log', level, tag, text });
  };

  vm.registerFunction('new', (object) => {
    requireTable(object, 'new');
  });
  vm.registerFunction('get', (object, featureIndex) => {
    const index = requireInteger(featureIndex, 2, 'get');
    const hooks = hooksFor(classHooks, requireTable(object, 'get'));
    const handledValue = hooks?.get?.(object as LuaObjectDescriptor, index);
    return handledValue?.[0] ? [true, handledValue[1]] : [false];
  });
  vm.registerFunction('set', (object, featureIndex, value) => {
    const index = requireInteger(featureIndex, 2, 'set');
    const hooks = hooksFor(classHooks, requireTable(object, 'set'));
    return [hooks?.set?.(object as LuaObjectDescriptor, index, value ?? null) ?? false];
  });
  vm.registerFunction('execute', (object, methodIndex, ...methodArguments) => {
    const index = requireInteger(methodIndex, 2, 'execute');
    const descriptor = requireTable(object, 'execute');
    const results = hooksFor(classHooks, descriptor)?.execute?.(object as LuaObjectDescriptor, index, methodArguments);
    if (results === undefined) {
      log(LogLevel.debug, RUNTIME_LOG_TAG, `${descriptorName(descriptor)}:execute(${index}) not implemented`);
      return [];
    }
    return results;
  });
  vm.registerFunction('log_text', (level, text) => {
    log(toLogLevel(requireInteger(level, 1, 'log')), SCRIPT_LOG_TAG, String(text));
  });
  vm.registerFunction('loop', () => {
    if (runtime.isUnwindRequested()) throw new Error('reload');
    serveCommands(vm, runtime, log);
  });
  vm.registerFunction('init', () => {
    runtime.cluState = runtime.emergency ? CluState.emergency : CluState.ok;
    log(LogLevel.info, RUNTIME_LOG_TAG, `SYSTEM.Init (${runtime.emergency ? 'emergency' : 'ok'})`);
  });
  vm.registerFunction('wait', (milliseconds) => {
    runtime.sleep(milliseconds == null ? 0 : requireInteger(milliseconds, 1, 'wait'));
  });
  vm.registerFunction('report', (address, port, body) => {
    runtime.post({
      type: 'report',
      address: requireString(address, 1, 'report'),
      port: requireInteger(port, 2, 'report'),
      body: requireString(body, 3, 'report'),
    });
  });
  vm.registerFunction('millis', () => [Math.floor(runtime.monotonicMilliseconds())]);
  vm.registerFunction('remote', (address, script) => {
    const remoteCallId = runtime.sendRemoteCall(parseRemoteAddress(address), requireString(script, 2, 'remote'));
    return remoteCallId === undefined ? [] : [remoteCallId]; // nil: not sent
  });
  vm.registerFunction('take_remote_result', () => {
    const remoteResult = runtime.takeRemoteResult();
    if (remoteResult === undefined) return [];
    return remoteResult.resultText === null ? [remoteResult.remoteCallId] : [remoteResult.remoteCallId, remoteResult.resultText];
  });
  vm.setCluField('root', rootPath);
  vm.setCluField('sn', runtime.settings.serialNumber);
  vm.setCluField('gate', false);
  vm.runChunk(BINDING_CHUNK, '=clu_binding');
}

/** One SYSTEM.Loop tick (firmware l_loop): up to CALLS_PER_LOOP req: calls, the first one awaited. */
function serveCommands(
  vm: LuaVm,
  runtime: CluRuntime,
  log: (level: LogLevelValue, tag: string, text: string) => void,
): void {
  let call = runtime.receiveLuaCall(LOOP_WAIT_MS);
  for (let servedCount = 1; call !== undefined; servedCount++) {
    serveLuaCall(vm, runtime, call, log);
    call = servedCount < CALLS_PER_LOOP ? runtime.receiveLuaCall(0) : undefined;
  }
}

/** Firmware exec_request: the answer always goes back, "nil" also when os.exit() ends the VM. */
function serveLuaCall(
  vm: LuaVm,
  runtime: CluRuntime,
  call: LuaCallMessage,
  log: (level: LogLevelValue, tag: string, text: string) => void,
): void {
  let answerText = 'nil';
  try {
    const evaluation = vm.evaluate(call.expression, call.fromAddress);
    answerText = evaluation.text;
    if (!evaluation.ok) log(LogLevel.warning, RUNTIME_LOG_TAG, `req '${call.expression}' failed: ${evaluation.error}`);
  } finally {
    runtime.post({ type: 'luaResult', callId: call.callId, text: answerText });
  }
}

function hooksFor(classHooks: Map<number, ClassHooks>, object: LuaObjectDescriptor | LuaTable): ClassHooks | undefined {
  return object instanceof LuaObjectDescriptor ? classHooks.get(object.classId) : undefined;
}

function descriptorName(object: LuaObjectDescriptor | LuaTable): string {
  return object instanceof LuaObjectDescriptor ? object.name : '?';
}

/** luaL_checktype(L, n, LUA_TTABLE): an OBJECT table arrives as a descriptor, any other as a LuaTable. */
function requireTable(value: LuaValue | undefined, functionName: string): LuaObjectDescriptor | LuaTable {
  if (value instanceof LuaObjectDescriptor || value instanceof LuaTable) return value;
  throw new Error(`bad argument #1 to '${functionName}' (table expected)`);
}

/** luaL_checkinteger. */
function requireInteger(value: LuaValue | undefined, position: number, functionName: string): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) return Number(value);
  throw new Error(`bad argument #${position} to '${functionName}' (number has no integer representation)`);
}

/** luaL_checkstring: numbers are accepted and converted, as in Lua. */
function requireString(value: LuaValue | undefined, position: number, functionName: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  throw new Error(`bad argument #${position} to '${functionName}' (string expected)`);
}

/** Firmware l_log: 1 error, 2 warning, 4 debug, anything else info. */
function toLogLevel(level: number): LogLevelValue {
  return level === LogLevel.error || level === LogLevel.warning || level === LogLevel.debug ? level : LogLevel.info;
}

/** Firmware l_remote: the OM.LUA number (0xC0A80191 = 192.168.1.145) or a dotted string. */
function parseRemoteAddress(address: LuaValue | undefined): string {
  if (typeof address === 'number' || typeof address === 'bigint') {
    const numeric = Number(BigInt.asUintN(32, typeof address === 'bigint' ? address : BigInt(Math.trunc(address))));
    return [24, 16, 8, 0].map((shift) => (numeric >>> shift) & 0xff).join('.');
  }
  const octets = requireString(address, 1, 'remote').split('.');
  if (octets.length !== 4 || !octets.every((octet) => /^\d+$/.test(octet) && Number(octet) <= 255)) {
    throw new Error('bad remote CLU address');
  }
  return octets.map(Number).join('.');
}
