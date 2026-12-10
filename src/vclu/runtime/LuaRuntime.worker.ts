/**
 * The Lua worker ("Lua task", TODO.md D2): owns the Lua VM, runs MAIN.LUA forever and never does
 * I/O besides drive a:\ — no timer, socket or Promise while a VM runs, so nothing in here can be
 * starved by `repeat SYSTEM.Loop() until false`. Port of the VM lifecycle in
 * components/clu_lua/clu_lua.c (lua_task, run_vm, vm_new, run_script, idle_loop).
 *
 * Started by LuaHost; protocol in LuaBridgeMessages.ts.
 */
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads';
import { A_DRIVE_VIRTUAL_PATH, aDriveMount, resolveDriveFileName } from '../drives/Drives.js';
import { installCluBinding, type CluRuntime } from './CluBinding.js';
import { endsVm, LuaError, LuaVm } from './lua-wasm/LuaVm.js';
import type {
  CluStateValue, HostToRuntimeMessage, LogLevelValue, LuaCallMessage, LuaRuntimeSettings, LuaRuntimeWorkerData,
  RemoteResultMessage, RuntimeToHostMessage,
} from './LuaBridgeMessages.js';
import { CluState, LogLevel, UNWIND_REQUEST, UnwindRequest, WAKE_COUNTER } from './LuaBridgeMessages.js';
import { VirtualClock } from '../clock/VirtualClock.js';
import { normalizeTimeZoneIndex, TIME_ZONE_RULES } from '../clock/TimeZones.js';

/** Firmware Lua copied by `npm run build:vclu` (scripts/copy-vclu-lua.mjs). */
const FIRMWARE_LUA_DIRECTORY = new URL('../lua/', import.meta.url);
const MAIN_SCRIPT = 'MAIN.LUA';
const BAD_MAIN_SCRIPT = 'BAD_M.LUA';
const EMERGENCY_SCRIPT = 'EMERGNCY.LUA';
const LOG_TAG = 'lua';
/** Firmware idle_loop: pause after a failing SYSTEM.Loop. */
const LOOP_ERROR_PAUSE_MS = 100;
/** Firmware clu_crash.c LUA_BOOT_LOOP_WINDOW_S / LUA_BOOT_LOOP_CRASHES. */
const BOOT_LOOP_WINDOW_SECONDS = 120;
const BOOT_LOOP_RESTARTS = 2;
/**
 * Remote CLU calls handed to main and not answered yet. Firmware: REMOTE_QUEUE (16) waiting in
 * udp_server_remote_exec's queue plus the one being sent; a call past it is not sent (nil).
 * deviation: here a call counts until its result reaches the worker, not until it is sent.
 */
const MAX_REMOTE_CALLS_IN_FLIGHT = 17;

class LuaRuntime implements CluRuntime {
  emergency = false;
  private _cluState: CluStateValue = CluState.starting;
  private readonly _clock: VirtualClock;
  private _bootMilliseconds: number;
  /** VM lifetimes in a row that ended early in os.exit() or a trap (firmware s_lua_boot_crashes). */
  private _earlyRestartCount = 0;
  /** Firmware udp_server_remote_exec s_next_id: kept across VM lifetimes, never 0. */
  private _lastRemoteCallId = 0;
  private readonly _remoteCallsInFlight = new Set<number>();
  /** Results not yet given to Lua (firmware s_remote_res). */
  private readonly _remoteResults: RemoteResultMessage[] = [];
  /** The VM of this lifetime (the emergency VM after a failed MAIN.LUA). */
  private _vm: LuaVm | null = null;
  private _timeZoneIndex: number;

  constructor(
    readonly settings: LuaRuntimeSettings,
    private readonly _wakeWords: Int32Array,
    private readonly _commandPort: MessagePort,
    private readonly _firmwareLua: { prelude: Buffer; objects: Buffer },
  ) {
    this._clock = new VirtualClock(settings.clockOffsetMilliseconds);
    if (settings.skipMainScript) this._earlyRestartCount = BOOT_LOOP_RESTARTS;
    this._timeZoneIndex = normalizeTimeZoneIndex(settings.timeZoneIndex);
    this._bootMilliseconds = this._clock.monotonicMilliseconds();
  }

  /** Firmware lua_task: VM lifetimes back to back until a halt request. */
  async run(): Promise<void> {
    for (;;) {
      this._bootMilliseconds = this._clock.monotonicMilliseconds(); // Uptime restarts, as after a reboot
      const request = await this._runLifetime();
      if (request === UnwindRequest.halt) return;
    }
  }

  get cluState(): CluStateValue {
    return this._cluState;
  }

  set cluState(cluState: CluStateValue) {
    this._cluState = cluState;
    this.post({ type: 'state', cluState });
  }

  uptimeSeconds(): number {
    return Math.floor((this._clock.monotonicMilliseconds() - this._bootMilliseconds) / 1000);
  }

  monotonicMilliseconds(): number {
    return this._clock.monotonicMilliseconds();
  }

  wallSeconds(): number {
    return this._clock.wallSeconds();
  }

  setWallSeconds(epochSeconds: number): void {
    this._clock.setWallSeconds(epochSeconds);
    this.post({ type: 'clockSet', offsetMilliseconds: this._clock.offsetMilliseconds });
  }

  post(message: RuntimeToHostMessage): void {
    parentPort!.postMessage(message);
  }

  isUnwindRequested(): boolean {
    return Atomics.load(this._wakeWords, UNWIND_REQUEST) !== UnwindRequest.none;
  }

  receiveLuaCall(timeoutMs: number): LuaCallMessage | undefined {
    const wakeCountSeen = Atomics.load(this._wakeWords, WAKE_COUNTER);
    let call = this._receiveNextLuaCall();
    if (call === undefined && timeoutMs > 0 && !this.isUnwindRequested()) {
      Atomics.wait(this._wakeWords, WAKE_COUNTER, wakeCountSeen, timeoutMs);
      call = this._receiveNextLuaCall();
    }
    return call;
  }

  sendRemoteCall(ipAddress: string, script: string): number | undefined {
    if (this._remoteCallsInFlight.size >= MAX_REMOTE_CALLS_IN_FLIGHT) {
      this._log(LogLevel.warning, `remote queue full, dropped: ${script}`);
      return undefined;
    }
    this._lastRemoteCallId = this._lastRemoteCallId >= 0xffffffff ? 1 : this._lastRemoteCallId + 1;
    const remoteCallId = this._lastRemoteCallId;
    this._remoteCallsInFlight.add(remoteCallId);
    this.post({ type: 'remoteCall', remoteCallId, ipAddress, script });
    return remoteCallId;
  }

  takeRemoteResult(): RemoteResultMessage | undefined {
    return this._remoteResults.shift();
  }

  setTimeZone(timeZoneIndex: number): void {
    const normalizedIndex = normalizeTimeZoneIndex(timeZoneIndex);
    if (normalizedIndex === this._timeZoneIndex) return;
    this._timeZoneIndex = normalizedIndex;
    this._vm?.setZone(TIME_ZONE_RULES[normalizedIndex]);
    this._log(LogLevel.info, `time zone ${normalizedIndex} (${TIME_ZONE_RULES[normalizedIndex]})`);
  }

  sleep(milliseconds: number): void {
    const deadline = performance.now() + milliseconds;
    for (let remaining = milliseconds; remaining > 0 && !this.isUnwindRequested(); remaining = deadline - performance.now()) {
      Atomics.wait(this._wakeWords, UNWIND_REQUEST, UnwindRequest.none, remaining);
    }
  }

  /** Read main's messages up to the next req: call; remote results on the way are kept for Lua. */
  private _receiveNextLuaCall(): LuaCallMessage | undefined {
    for (let received = receiveMessageOnPort(this._commandPort); received !== undefined;
      received = receiveMessageOnPort(this._commandPort)) {
      const message = received.message as HostToRuntimeMessage;
      if (message.type === 'luaCall') return message;
      this._remoteCallsInFlight.delete(message.remoteCallId);
      this._remoteResults.push(message);
    }
    return undefined;
  }

  /**
   * One VM lifetime, like one boot of the real CLU. Ends with the reload / halt request taken; a
   * VM that died (os.exit(), trap) is reported as a restart request, and main answers with a reload.
   */
  private async _runLifetime(): Promise<number> {
    try {
      const request = await this._runVm();
      this._earlyRestartCount = 0; // any other end of a boot ends the streak
      return request;
    } catch (error) {
      if (!endsVm(error)) throw error;
      const early = this.uptimeSeconds() < BOOT_LOOP_WINDOW_SECONDS;
      this._earlyRestartCount = early ? Math.min(this._earlyRestartCount + 1, BOOT_LOOP_RESTARTS) : 0;
      const reason = error instanceof Error ? error.message : String(error);
      this._log(LogLevel.error, `Lua VM ended: ${reason}`);
      this.post({ type: 'restartRequested', reason });
      return this._takeUnwindRequest();
    }
  }

  /** Firmware run_vm: MAIN.LUA; on a fatal error BAD_M.LUA and EMERGNCY.LUA in a fresh VM. */
  private async _runVm(): Promise<number> {
    this._remoteResults.length = 0; // firmware drop_remote_results: their Lua threads died with the old VM
    this.emergency = false;
    this.cluState = CluState.starting;
    let vm = await this._createVm();
    if (vm !== null && this._driveFileExists(MAIN_SCRIPT)) {
      if (this._earlyRestartCount >= BOOT_LOOP_RESTARTS) {
        this._log(LogLevel.error, `${MAIN_SCRIPT} ended the Lua VM on the last boots, not run`);
      } else if (this._runScript(vm, MAIN_SCRIPT) && !this.isUnwindRequested()) {
        this._idleLoop(vm);
      }
      if (!this.isUnwindRequested()) {
        this._log(LogLevel.error, `${MAIN_SCRIPT} failed -> emergency mode`);
        this._keepAsBadMainScript();
        vm.close();
        this.emergency = true;
        this.cluState = CluState.emergency;
        vm = await this._createVm();
        if (vm !== null && this._driveFileExists(EMERGENCY_SCRIPT)) this._runScript(vm, EMERGENCY_SCRIPT);
      }
    } else if (vm !== null) {
      this._log(LogLevel.warning, `no ${MAIN_SCRIPT}, idle`);
    }
    if (vm === null) {
      this._log(LogLevel.error, 'cannot create the Lua VM');
      return this._takeUnwindRequest();
    }
    this._idleLoop(vm); // returns at once if the request unwound a script
    const request = this._takeUnwindRequest(); // before close: the close hooks may log again
    vm.close();
    return request;
  }

  /** Firmware vm_new: libraries, __clu, prelude, objects.lua, default checkAlive(); null on a Lua error. */
  private async _createVm(): Promise<LuaVm | null> {
    let vm: LuaVm | undefined;
    try {
      vm = await LuaVm.create({
        memoryLimitBytes: this.settings.memoryLimitBytes,
        host: {
          monotonicMilliseconds: () => this.monotonicMilliseconds(),
          wallSeconds: () => this.wallSeconds(),
          isUnwindRequested: () => this.isUnwindRequested(),
        },
        mounts: [aDriveMount(this.settings.aDriveDirectory)],
        print: (text) => this._log(LogLevel.info, text),
        printErr: (text) => this._log(LogLevel.error, text),
      });
      vm.setZone(TIME_ZONE_RULES[this._timeZoneIndex]); // before any script: os.date in the CLU zone
      this._vm = vm;
      installCluBinding(vm, this, A_DRIVE_VIRTUAL_PATH);
      vm.runChunk(this._firmwareLua.prelude, '=prelude');
      vm.runChunk(this._firmwareLua.objects, '=objects');
      vm.runChunk('__clu = nil', '=vclu'); // Lua code that needs it captured it while loading
      const defaultAnswer = this.emergency ? 'emergency' : this.settings.serialNumber.toString(16).padStart(8, '0');
      vm.runChunk(`function checkAlive() return "${defaultAnswer}" end`, '=checkAlive');
      return vm;
    } catch (error) {
      if (!(error instanceof LuaError)) throw error;
      this._log(LogLevel.error, error.message);
      vm?.close();
      return null;
    }
  }

  /** Firmware run_script: false on a load / runtime error; MAIN.LUA normally never returns. */
  private _runScript(vm: LuaVm, fileName: string): boolean {
    const virtualPath = `${A_DRIVE_VIRTUAL_PATH}/${fileName}`;
    this._log(LogLevel.info, `running ${virtualPath}`);
    try {
      vm.runFile(virtualPath);
    } catch (error) {
      if (!(error instanceof LuaError)) throw error;
      if (this.isUnwindRequested()) this._log(LogLevel.info, `${virtualPath} stopped for the reload`);
      else this._log(LogLevel.error, `${virtualPath}: ${error.message}`);
      return false;
    }
    this._log(LogLevel.warning, `${virtualPath} returned`);
    return true;
  }

  /** Firmware idle_loop: serve SYSTEM.Loop until a reload / halt request. */
  private _idleLoop(vm: LuaVm): void {
    if (this.cluState === CluState.starting) this.cluState = this.emergency ? CluState.emergency : CluState.ok;
    while (!this.isUnwindRequested()) {
      try {
        vm.runChunk('SYSTEM.Loop()', '=SYSTEM.Loop');
      } catch (error) {
        if (!(error instanceof LuaError)) throw error;
        if (this.isUnwindRequested()) break;
        this._log(LogLevel.error, `SYSTEM.Loop: ${error.message}`);
        this.sleep(LOOP_ERROR_PAUSE_MS);
      }
    }
  }

  private _driveFileExists(fileName: string): boolean {
    return existsSync(this._driveFilePath(fileName));
  }

  /** As the CLU firmware: the failed MAIN.LUA is kept as BAD_M.LUA. */
  private _keepAsBadMainScript(): void {
    try {
      rmSync(this._driveFilePath(BAD_MAIN_SCRIPT), { force: true });
      renameSync(this._driveFilePath(MAIN_SCRIPT), join(this.settings.aDriveDirectory, BAD_MAIN_SCRIPT));
    } catch (error) {
      this._log(LogLevel.error, `cannot rename ${MAIN_SCRIPT} to ${BAD_MAIN_SCRIPT}: ${String(error)}`);
    }
  }

  private _driveFilePath(fileName: string): string {
    const directory = this.settings.aDriveDirectory;
    return join(directory, resolveDriveFileName(directory, fileName));
  }

  /** Wait (no VM running) for main's reload / halt request and take it. */
  private _takeUnwindRequest(): number {
    while (!this.isUnwindRequested()) Atomics.wait(this._wakeWords, UNWIND_REQUEST, UnwindRequest.none);
    return Atomics.exchange(this._wakeWords, UNWIND_REQUEST, UnwindRequest.none);
  }

  private _log(level: LogLevelValue, text: string): void {
    this.post({ type: 'log', level, tag: LOG_TAG, text });
  }
}

const { settings, wakeWords, commandPort } = workerData as LuaRuntimeWorkerData;
const runtime = new LuaRuntime(settings, new Int32Array(wakeWords), commandPort, readFirmwareLua());
await runtime.run();
commandPort.close();

function readFirmwareLua(): { prelude: Buffer; objects: Buffer } {
  const readFirmwareFile = (fileName: string): Buffer => {
    const fileUrl = new URL(fileName, FIRMWARE_LUA_DIRECTORY);
    if (!existsSync(fileUrl)) {
      throw new Error(`${fileUrl.pathname} missing: build with \`npm run build:vclu\` (a plain \`npm run build\` does not copy the firmware Lua)`);
    }
    return readFileSync(fileUrl);
  };
  return { prelude: readFirmwareFile('prelude.lua'), objects: readFirmwareFile('objects.lua') };
}
