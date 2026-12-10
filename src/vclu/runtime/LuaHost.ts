/**
 * Main-thread side of the Lua worker (TODO.md D2): starts LuaRuntime.worker, hands it req: calls
 * and reload / halt requests, and turns its messages into callbacks. Firmware counterpart:
 * clu_lua_call / clu_lua_reload / clu_lua_halt in components/clu_lua/clu_lua.c.
 */
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type {
  CluStateValue, HostToRuntimeMessage, LogLevelValue, LuaCallMessage, LuaRuntimeWorkerData, RuntimeToHostMessage,
} from './LuaBridgeMessages.js';
import { CluState, LogLevel, UNWIND_REQUEST, UnwindRequest, WAKE_COUNTER, WAKE_WORD_COUNT } from './LuaBridgeMessages.js';
import { DEFAULT_MEMORY_LIMIT_BYTES } from './lua-wasm/LuaVm.js';
import { VirtualClock } from '../clock/VirtualClock.js';
import { Logger } from '../log/Logger.js';

const WORKER_SCRIPT = new URL('./LuaRuntime.worker.js', import.meta.url);
/**
 * Firmware s_reqs queue length. Calls past it wait on the main side; each call's timeout covers
 * the wait, so the oldest waiting call is rejected first (clu_lua_call's xQueueSend timeout).
 */
export const MAX_QUEUED_CALLS = 16;
/** clu_lua_halt: how long the script gets to reach an instruction check and run the close hooks. */
const HALT_TIMEOUT_MS = 5000;
/** Firmware CLU_FW_VERSION of the CLU_ZWAVE_2 identity (D4). */
const DEFAULT_FIRMWARE_VERSION = '5.15.24-2635';

export interface LuaHostOptions {
  /** Host directory of drive a:\. */
  aDriveDirectory: string;
  serialNumber: number;
  firmwareVersion?: string;
  memoryLimitBytes?: number;
  /**
   * The main thread's copy of the virtual clock: its offset goes to the worker at start and
   * follows SetDateTime in the VM (default: a new clock without offset).
   */
  clock?: VirtualClock;
  /** clientReport body to send to address:port (firmware cfg.report). */
  onReport(address: string, port: number, body: string): void;
  /**
   * Lua call on another CLU (firmware cfg.remote); answer with postRemoteResult. Without it every
   * remote call gets no answer (nil).
   */
  onRemoteCall?(remoteCallId: number, ipAddress: string, script: string): void;
  /** Lua and runtime log lines (default: a console Logger). */
  logger?: Logger;
  /** SetDateTime in the VM moved the clock (already applied to `clock`): persist the offset. */
  onClockSet?(offsetMilliseconds: number): void;
  /** CLU TimeZone (feature 23) for the VM at start (default 0, Europe/Warsaw). */
  timeZoneIndex?: number;
  /** A local CLU feature was set from Lua (firmware cfg.clu_feature). */
  onCluFeature?(featureIndex: number, stringValue: string | null, numericValue: number): void;
}

export class LuaCallTimeoutError extends Error {}

interface PendingCall {
  message: LuaCallMessage;
  resolve(text: string): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  /** Timed out after it was handed to the worker: its answer is dropped. */
  abandoned: boolean;
}

export class LuaHost {
  private _worker: Worker | null = null;
  private readonly _wakeWords = new Int32Array(new SharedArrayBuffer(WAKE_WORD_COUNT * Int32Array.BYTES_PER_ELEMENT));
  private _commandPort: MessagePort | null = null;
  private _cluState: CluStateValue = CluState.starting;
  private _nextCallId = 1;
  /** Handed to the worker, not answered yet (abandoned ones included: they still hold a queue slot). */
  private readonly _queuedCalls = new Map<number, PendingCall>();
  private readonly _waitingCalls: PendingCall[] = [];
  private _halting = false;
  readonly clock: VirtualClock;
  private readonly _logger: Logger;

  constructor(private readonly _options: LuaHostOptions) {
    this.clock = _options.clock ?? new VirtualClock();
    this._logger = _options.logger ?? new Logger();
  }

  get cluState(): CluStateValue {
    return this._cluState;
  }

  /**
   * Start the worker; resolves when its first VM is starting, rejects if the worker fails before.
   * @param skipMainScript the process boot-loops (diag/LuaBootLoop.ts): the first VM skips MAIN.LUA.
   */
  start({ skipMainScript = false }: { skipMainScript?: boolean } = {}): Promise<void> {
    const channel = new MessageChannel();
    this._commandPort = channel.port1;
    const workerData: LuaRuntimeWorkerData = {
      settings: {
        aDriveDirectory: this._options.aDriveDirectory,
        serialNumber: this._options.serialNumber,
        firmwareVersion: this._options.firmwareVersion ?? DEFAULT_FIRMWARE_VERSION,
        memoryLimitBytes: this._options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES,
        clockOffsetMilliseconds: this.clock.offsetMilliseconds,
        skipMainScript,
        timeZoneIndex: this._options.timeZoneIndex ?? 0,
      },
      wakeWords: this._wakeWords.buffer as SharedArrayBuffer,
      commandPort: channel.port2,
    };
    const worker = new Worker(WORKER_SCRIPT, { workerData, transferList: [channel.port2] });
    this._worker = worker;
    return new Promise<void>((resolve, reject) => {
      let started = false;
      worker.on('message', (message: RuntimeToHostMessage) => {
        this._handleMessage(message);
        if (!started && message.type === 'state') {
          started = true;
          resolve();
        }
      });
      worker.on('error', (error: Error) => {
        if (started) this._log(LogLevel.error, `Lua worker failed: ${error.stack ?? error.message}`);
        else reject(error);
      });
      worker.on('exit', (exitCode) => {
        if (!this._halting) this._log(LogLevel.error, `Lua worker stopped (exit code ${exitCode})`);
        this._worker = null;
        this._commandPort?.close();
        this._commandPort = null;
        this._rejectAllCalls(new Error('Lua runtime stopped'));
        if (!started) reject(new Error(`Lua worker stopped before it started (exit code ${exitCode})`));
      });
    });
  }

  /**
   * One req: call (firmware clu_lua_call): resolves with the tostring of the first result ("nil"
   * if none or on a Lua error); rejects with LuaCallTimeoutError after @p timeoutMs.
   */
  call(expression: string, fromAddress: string, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this._commandPort === null) {
        reject(new Error('Lua runtime is not running'));
        return;
      }
      const pendingCall: PendingCall = {
        message: { type: 'luaCall', callId: this._nextCallId++, expression, fromAddress },
        resolve,
        reject,
        timer: setTimeout(() => this._timeOut(pendingCall), timeoutMs),
        abandoned: false,
      };
      if (this._queuedCalls.size < MAX_QUEUED_CALLS) this._hand(pendingCall);
      else this._waitingCalls.push(pendingCall);
    });
  }

  /** Answer of a remote CLU call (firmware clu_lua_post_remote); null: no answer or not sent. */
  postRemoteResult(remoteCallId: number, resultText: string | null): void {
    if (this._commandPort === null) return;
    this._commandPort.postMessage({ type: 'remoteResult', remoteCallId, resultText } satisfies HostToRuntimeMessage);
    this._wake();
  }

  /** Soft reset (firmware clu_lua_reload): unwind the script, close hooks, fresh VM. */
  reload(): void {
    // A pending halt wins over a reload.
    Atomics.compareExchange(this._wakeWords, UNWIND_REQUEST, UnwindRequest.none, UnwindRequest.reload);
    this._wake();
  }

  /** Unwind the script, run the close hooks, end the worker (firmware clu_lua_halt). */
  async halt(timeoutMs = HALT_TIMEOUT_MS): Promise<void> {
    const worker = this._worker;
    if (worker === null) return;
    this._halting = true;
    const exited = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
    Atomics.store(this._wakeWords, UNWIND_REQUEST, UnwindRequest.halt);
    this._wake();
    let haltTimer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => { haltTimer = setTimeout(() => resolve(true), timeoutMs); });
    const stoppedInTime = await Promise.race([exited.then(() => true), timedOut.then(() => false)]);
    clearTimeout(haltTimer);
    if (!stoppedInTime) {
      this._log(LogLevel.error, `Lua worker did not stop in ${timeoutMs} ms, terminated`);
      await worker.terminate();
    }
  }

  private _handleMessage(message: RuntimeToHostMessage): void {
    switch (message.type) {
      case 'luaResult':
        this._settle(message.callId, message.text);
        break;
      case 'report':
        this._options.onReport(message.address, message.port, message.body);
        break;
      case 'cluFeature':
        this._options.onCluFeature?.(message.featureIndex, message.stringValue, message.numericValue);
        break;
      case 'remoteCall':
        if (this._options.onRemoteCall === undefined) this.postRemoteResult(message.remoteCallId, null);
        else this._options.onRemoteCall(message.remoteCallId, message.ipAddress, message.script);
        break;
      case 'log':
        this._log(message.level, message.text, message.tag);
        break;
      case 'state':
        this._cluState = message.cluState;
        break;
      case 'clockSet':
        this.clock.offsetMilliseconds = message.offsetMilliseconds;
        this._options.onClockSet?.(message.offsetMilliseconds);
        break;
      case 'restartRequested':
        // Firmware: the CLU reboots. Until the services restart with it, a reload stands in.
        this.reload();
        break;
    }
  }

  private _hand(pendingCall: PendingCall): void {
    this._queuedCalls.set(pendingCall.message.callId, pendingCall);
    this._commandPort!.postMessage(pendingCall.message);
    this._wake();
  }

  private _wake(): void {
    Atomics.add(this._wakeWords, WAKE_COUNTER, 1);
    Atomics.notify(this._wakeWords, WAKE_COUNTER);
    Atomics.notify(this._wakeWords, UNWIND_REQUEST);
  }

  private _timeOut(pendingCall: PendingCall): void {
    const waitingIndex = this._waitingCalls.indexOf(pendingCall);
    if (waitingIndex >= 0) this._waitingCalls.splice(waitingIndex, 1);
    else pendingCall.abandoned = true; // the worker still runs it, as the firmware's Lua task does
    pendingCall.reject(new LuaCallTimeoutError(`Lua call timed out: ${pendingCall.message.expression}`));
  }

  private _settle(callId: number, text: string): void {
    const pendingCall = this._queuedCalls.get(callId);
    if (pendingCall === undefined) return;
    this._queuedCalls.delete(callId);
    clearTimeout(pendingCall.timer);
    if (!pendingCall.abandoned) pendingCall.resolve(text);
    const nextCall = this._waitingCalls.shift();
    if (nextCall !== undefined) this._hand(nextCall);
  }

  private _rejectAllCalls(error: Error): void {
    for (const pendingCall of [...this._queuedCalls.values(), ...this._waitingCalls]) {
      clearTimeout(pendingCall.timer);
      if (!pendingCall.abandoned) pendingCall.reject(error);
    }
    this._queuedCalls.clear();
    this._waitingCalls.length = 0;
  }

  private _log(level: LogLevelValue, text: string, tag = 'lua_host'): void {
    this._logger.log(level, tag, text);
  }
}
