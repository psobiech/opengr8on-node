/**
 * The vCLU Lua VM: Lua 5.3.6 built like the firmware's (float numbers, 64-bit integers, C
 * recursion limit 120) as WebAssembly (native/lua-wasm, TODO.md 2.4). Runs only inside the Lua
 * worker; every call is synchronous. One VM per instance; close() ends it.
 *
 * __clu functions are host (TypeScript) functions behind one C trampoline; their arguments and
 * results cross as LuaValue (LuaValueCodec.ts). A host function may call evaluate() re-entrantly:
 * that is how req: calls run nested inside SYSTEM.Loop (__clu.loop).
 *
 * os.exit() (Emscripten exit()) and a wasm trap leave the module's C state half unwound: the VM
 * then counts as closed, and the call that reached it throws LuaExitError / the RuntimeError.
 */
import createLuaModule, { type EmscriptenNode, type LuaModule } from './lua53.mjs';
import {
  decodeValueList,
  encodeErrorResult,
  encodeOkResult,
  encodeSingleValue,
  type LuaEncodable,
  type LuaValue,
} from './LuaValueCodec.js';

export interface LuaVmHost {
  /** Monotonic clock for the req: time limit. */
  monotonicMilliseconds(): number;
  /** Virtual wall clock (os.time / os.date), seconds since the epoch. */
  wallSeconds(): number;
  /** Reload / halt requested: the VM unwinds out of every pcall at its next instruction check. */
  isUnwindRequested(): boolean;
}

/** Results are returned as a list (several Lua results); nothing returned = no results. */
export type LuaHostFunction = (...args: LuaValue[]) => readonly LuaEncodable[] | void;

export interface LuaMount {
  /** Absolute path inside the VM, e.g. "/a". */
  virtualPath: string;
  hostDirectory: string;
  /**
   * Host file name for a name Lua looks up in @p parentHostDirectory (e.g. FAT case folding,
   * drives/Drives.ts); default: the name unchanged.
   */
  resolveName?: (parentHostDirectory: string, requestedName: string) => string;
}

export interface LuaVmOptions {
  /** Lua heap limit (firmware CLU_LUA_MEM_LIMIT_KB): growth past it is a Lua "not enough memory" error. */
  memoryLimitBytes: number;
  host: LuaVmHost;
  /** Host directories visible to Lua; nothing else of the host file system is. */
  mounts?: readonly LuaMount[];
  /** io.write / stdout and stderr of the VM (default: console). */
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

export interface LuaEvaluation {
  ok: boolean;
  /** tostring of the first result; "nil" when there is none or the call failed. */
  text: string;
  error?: string;
}

export class LuaError extends Error {}

/** Lua called os.exit(): the VM is gone (firmware: the CLU reboots). */
export class LuaExitError extends Error {
  constructor(readonly exitStatus: number) {
    super(`Lua called os.exit(${exitStatus})`);
  }
}

/** Firmware answer buffer: udp_server.c `val[BUF_SZ - 64]`, BUF_SZ 1500. */
export const REQUEST_ANSWER_CAPACITY = 1500 - 64;
/** Firmware REQ_BUDGET_MS: a req: call is aborted after this. */
export const REQUEST_TIME_LIMIT_MS = 2500;
/** Firmware CLU_LUA_MEM_LIMIT_KB default. */
export const DEFAULT_MEMORY_LIMIT_BYTES = 4096 * 1024;

export class LuaVm {
  private readonly _hostFunctions: LuaHostFunction[] = [];
  private _closed = false;

  private constructor(private readonly _module: LuaModule) {}

  static async create(options: LuaVmOptions): Promise<LuaVm> {
    let virtualMachine: LuaVm | null = null;
    const module = await createLuaModule({
      cluHost: {
        monotonicMilliseconds: () => options.host.monotonicMilliseconds(),
        wallSeconds: () => options.host.wallSeconds(),
        isUnwindRequested: () => options.host.isUnwindRequested(),
        call: (functionId, argumentsPointer, argumentsLength, resultPointerPointer) =>
          virtualMachine!._callHostFunction(functionId, argumentsPointer, argumentsLength, resultPointerPointer),
      },
      print: options.print ?? ((text) => console.log(text)),
      printErr: options.printErr ?? ((text) => console.error(text)),
    });
    virtualMachine = new LuaVm(module);
    installNameResolution(module);
    for (const mount of options.mounts ?? []) {
      module.FS.mkdirTree(mount.virtualPath);
      module.FS.mount(module.NODEFS, { root: mount.hostDirectory, resolveName: mount.resolveName }, mount.virtualPath);
    }
    if (module._clu_vm_new(options.memoryLimitBytes) !== 0) {
      throw new LuaError(virtualMachine._lastError());
    }
    return virtualMachine;
  }

  /** __clu[name] = function; must run before the setup removes __clu from the globals. */
  registerFunction(name: string, hostFunction: LuaHostFunction): void {
    const functionId = this._hostFunctions.push(hostFunction) - 1;
    const status = this._withCString(name, (namePointer) => this._module._clu_vm_register_function(namePointer, functionId));
    if (status !== 0) throw new LuaError(this._lastError());
  }

  /** __clu[name] = value (root, sn, gate, storage). */
  setCluField(name: string, value: LuaEncodable): void {
    const encoded = encodeSingleValue(value);
    const status = this._withCString(name, (namePointer) =>
      this._withBytes(encoded, (valuePointer) => this._module._clu_vm_set_clu_field(namePointer, valuePointer, encoded.length)));
    if (status !== 0) throw new LuaError(this._lastError());
  }

  /** Load (text only) and run a chunk; throws LuaError with the Lua message. */
  runChunk(source: string | Uint8Array, chunkName: string): void {
    const sourceBytes = typeof source === 'string' ? new TextEncoder().encode(source) : source;
    const status = this._enterLua(() => this._withBytes(sourceBytes, (sourcePointer) =>
      this._withCString(chunkName, (namePointer) => this._module._clu_vm_run_chunk(sourcePointer, sourceBytes.length, namePointer))));
    if (status !== 0) throw new LuaError(this._lastError());
  }

  /** Load (text only) and run a script by its path inside the VM (MAIN.LUA, EMERGNCY.LUA). */
  runFile(path: string): void {
    const status = this._enterLua(() => this._withCString(path, (pathPointer) => this._module._clu_vm_run_file(pathPointer)));
    if (status !== 0) throw new LuaError(this._lastError());
  }

  /** One req: call (firmware exec_request); never throws for a Lua error. */
  evaluate(
    expression: string,
    fromAddress: string,
    timeLimitMs = REQUEST_TIME_LIMIT_MS,
    answerCapacity = REQUEST_ANSWER_CAPACITY,
  ): LuaEvaluation {
    return this._enterLua(() => {
      const outputPointer = this._module._malloc(answerCapacity);
      try {
        const status = this._withCString(expression, (expressionPointer) =>
          this._withCString(fromAddress, (fromPointer) =>
            this._module._clu_vm_eval(expressionPointer, fromPointer, outputPointer, answerCapacity, timeLimitMs)));
        const text = this._module.UTF8ToString(outputPointer);
        return status === 0 ? { ok: true, text } : { ok: false, text, error: this._lastError() };
      } finally {
        this._module._free(outputPointer);
      }
    });
  }

  /** CLU time zone (feature 23) as a POSIX TZ rule; throws for an unsupported rule. */
  setZone(posixRule: string): void {
    const status = this._withCString(posixRule, (rulePointer) => this._module._clu_vm_set_zone(rulePointer));
    if (status !== 0) throw new LuaError(this._lastError());
  }

  /** Runs __shutdown (close hooks), then frees the VM. Not from inside a host function. */
  close(): void {
    if (this._closed) return;
    this._enterLua(() => this._module._clu_vm_close());
    this._closed = true;
  }

  /**
   * Every call that runs Lua code. Emscripten's exit() throws ExitStatus through the wasm frames
   * (and sets process.exitCode, put back here); a trap throws a RuntimeError. Both leave the C
   * state half unwound, so the VM counts as closed from then on.
   */
  private _enterLua<T>(runLua: () => T): T {
    if (this._closed) throw new LuaError('Lua VM is closed');
    const exitCodeBefore = process.exitCode;
    try {
      return runLua();
    } catch (error) {
      if (isEmscriptenExit(error)) {
        process.exitCode = exitCodeBefore;
        this._closed = true;
        throw new LuaExitError(error.status);
      }
      if (endsVm(error)) this._closed = true;
      throw error;
    }
  }

  private _callHostFunction(
    functionId: number,
    argumentsPointer: number,
    argumentsLength: number,
    resultPointerPointer: number,
  ): number {
    let result: Uint8Array;
    try {
      const argumentList = decodeValueList(this._module.HEAPU8.slice(argumentsPointer, argumentsPointer + argumentsLength));
      const hostFunction = this._hostFunctions[functionId];
      if (hostFunction === undefined) throw new Error(`unknown host function ${functionId}`);
      result = encodeOkResult(hostFunction(...argumentList) ?? []);
    } catch (error) {
      // A nested evaluate() that ended the VM must unwind to the outermost call, not become a Lua error.
      if (endsVm(error)) throw error;
      result = encodeErrorResult(error instanceof Error ? error.message : String(error));
    }
    const resultPointer = this._module._malloc(Math.max(result.length, 1));
    this._module.HEAPU8.set(result, resultPointer); // HEAPU8 read after malloc: memory may have grown
    new DataView(this._module.HEAPU8.buffer).setUint32(resultPointerPointer, resultPointer, true);
    return result.length;
  }

  private _lastError(): string {
    return this._module.UTF8ToString(this._module._clu_vm_last_error());
  }

  private _withCString<T>(text: string, use: (pointer: number) => T): T {
    const byteLength = this._module.lengthBytesUTF8(text) + 1;
    const pointer = this._module._malloc(byteLength);
    try {
      this._module.stringToUTF8(text, pointer, byteLength);
      return use(pointer);
    } finally {
      this._module._free(pointer);
    }
  }

  private _withBytes<T>(bytes: Uint8Array, use: (pointer: number) => T): T {
    const pointer = this._module._malloc(Math.max(bytes.length, 1));
    try {
      this._module.HEAPU8.set(bytes, pointer);
      return use(pointer);
    } finally {
      this._module._free(pointer);
    }
  }
}

/**
 * Apply each mount's resolveName to NODEFS lookups: Emscripten creates the node under the name
 * returned, so realPath() (and so every host file operation) uses the host file's own name.
 */
function installNameResolution(module: LuaModule): void {
  const nodeOperations = module.NODEFS.node_ops;
  const lookupHostName = nodeOperations.lookup;
  nodeOperations.lookup = (parent: EmscriptenNode, requestedName: string) => {
    const resolveName = parent.mount.opts.resolveName;
    const hostName = resolveName ? resolveName(module.NODEFS.realPath(parent), requestedName) : requestedName;
    return lookupHostName(parent, hostName);
  };
}

function isEmscriptenExit(error: unknown): error is { status: number } {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ExitStatus';
}

/** os.exit() (translated by _enterLua) or a wasm trap (WebAssembly.RuntimeError: abort, out of bounds). */
export function endsVm(error: unknown): boolean {
  return error instanceof LuaExitError || (error instanceof Error && error.name === 'RuntimeError');
}
