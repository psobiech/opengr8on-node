import dgram from 'node:dgram';
import { mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { TFTPServer } from './TFTPServer.js';
import { LuaHost } from './runtime/LuaHost.js';
import { CluState } from './runtime/LuaBridgeMessages.js';
import { VirtualClock } from './clock/VirtualClock.js';
import { normalizeTimeZoneIndex } from './clock/TimeZones.js';
import { StateStore } from './config/StateStore.js';
import { Logger, type TaggedLogger } from './log/Logger.js';
import { loadIdentity, saveIdentity, type DeviceIdentity } from './config/DeviceIdentity.js';
import { writeConfigFiles, type ModuleEntry } from './config/ConfigFiles.js';
import { writeDiagnosticPack } from './diag/DiagnosticPack.js';
import { LUA_BOOT_LOOP_WINDOW_SECONDS, LuaBootLoop } from './diag/LuaBootLoop.js';
import { CommandServer } from './udp/CommandServer.js';
import { KeyRing } from './udp/KeyRing.js';
import { RemoteCallClient } from './udp/RemoteCallClient.js';
import { SetupWindow } from './udp/SetupWindow.js';
import { localAddressTowards } from './udp/localAddress.js';

import { COMMAND_PORT } from '../constants.js';
import { broadcastAddress } from '../util/networkInterfaces.js';

/** runtime/state/clock.json: the virtual clock offset (SetDateTime survives a restart, as the RTC). */
const CLOCK_STATE_NAME = 'clock';
/** runtime/state/time.json: the CLU TimeZone (firmware NVS "clu_time" / "tz"). */
const TIME_STATE_NAME = 'time';
const TIME_ZONE_FEATURE = 23;
/** runtime/state/network.json: the last req_set_clu_ip for this CLU (firmware: static IP in NVS). */
const NETWORK_STATE_NAME = 'network';
/** Firmware bind(INADDR_ANY): every interface, broadcasts included. */
const ALL_INTERFACES = '0.0.0.0';

export interface ServerOptions {
  rootDirectory: string;
  /** runtime/state: what NVS / the RTC keep on the ESP32 (StateStore). */
  stateDirectory: string;
  /** Our address when no interface's subnet holds the peer (and the one logged at start). */
  localAddress: string;
  /**
   * Listen on every interface (default, as the firmware) or on the interface with this address
   * only: then on its unicast and its broadcast address.
   */
  listenAddress?: string;
  port?: number;
  /** TFTP port (default 69, which needs the privilege to bind it). */
  tftpPort?: number;
  /**
   * The host interface's MAC: the CLU's MAC. Serial number, PIN and project key are in
   * runtime/state/identity.json (DeviceIdentity.ts), made on the first start.
   */
  macAddress: string;
  /** Setup window after start [s] (firmware CLU_SETUP_WINDOW_S); 0 (default) = always open. */
  setupWindowSeconds?: number;
  /**
   * Modules listed in a:\CONFIG.JSON / config.txt without a bus, so OM can be tried with module
   * types it does not have (firmware CLU_DEBUG_EXTRA_MODULES, ConfigFiles.parseExtraModules).
   */
  extraModules?: readonly ModuleEntry[];
}

export class Server {
  private readonly _options: ServerOptions;
  private readonly _luaHost: LuaHost;
  private readonly _logger: Logger;
  private readonly _serverLog: TaggedLogger;
  private readonly _stateStore: StateStore;
  private readonly _setupWindow: SetupWindow;
  private readonly _commandServer: CommandServer;
  private readonly _remoteCallClient: RemoteCallClient;
  private readonly _identity: DeviceIdentity;
  private readonly _luaBootLoop: LuaBootLoop;
  private _luaBootSettleTimer: NodeJS.Timeout | null = null;

  private _commandSocket: dgram.Socket | null = null;
  private _broadcastSocket: dgram.Socket | null = null;
  private _tftpServer: TFTPServer | null = null;

  constructor(options: ServerOptions) {
    this._options = options;
    this._stateStore = new StateStore(options.stateDirectory);
    const clock = new VirtualClock();
    this._logger = new Logger({ wallMilliseconds: () => clock.wallMilliseconds() });
    this._serverLog = this._logger.tagged('server');
    clock.offsetMilliseconds = readClockOffset(this._stateStore, this._serverLog);
    const { identity, projectKey } = loadIdentity({
      stateStore: this._stateStore,
      macAddress: options.macAddress,
      legacyRuntimeDirectory: resolve(options.rootDirectory, '..'),
      legacyADriveDirectory: this._aDriveDirectory,
      log: this._serverLog,
    });
    this._identity = identity;
    this._luaBootLoop = new LuaBootLoop(this._stateStore, this._serverLog);
    let timeZoneIndex = readTimeZoneIndex(this._stateStore, this._serverLog);
    // Lua runs MAIN.LUA from a:\ (firmware CLU_FS_ROOT "/a"), EMERGNCY.LUA after a failure.
    this._luaHost = new LuaHost({
      aDriveDirectory: this._aDriveDirectory,
      serialNumber: identity.serialNumber,
      firmwareVersion: identity.variant.firmwareVersion,
      clock,
      logger: this._logger,
      onReport: (address, port, body) => this._commandServer.sendReport(address, port, body),
      onRemoteCall: (remoteCallId, ipAddress, script) => {
        void this._remoteCallClient.call(ipAddress, script)
          .then((resultText) => this._luaHost.postRemoteResult(remoteCallId, resultText));
      },
      onClockSet: (offsetMilliseconds) => writeClockOffset(this._stateStore, offsetMilliseconds, this._serverLog),
      timeZoneIndex,
      // Firmware on_clu_feature. NTP server 22: the host clock is authoritative; UseCloud 18: MQTT
      // (TODO.md 3.9); DNS 25 / 26: the host's resolver.
      onCluFeature: (featureIndex, _stringValue, numericValue) => {
        if (featureIndex !== TIME_ZONE_FEATURE || normalizeTimeZoneIndex(numericValue) === timeZoneIndex) return;
        timeZoneIndex = normalizeTimeZoneIndex(numericValue);
        writeState(this._stateStore, TIME_STATE_NAME, { timeZoneIndex }, this._serverLog);
      },
    });
    const udpLog = this._logger.tagged('udp');
    this._setupWindow = new SetupWindow({
      durationSeconds: options.setupWindowSeconds ?? 0,
      monotonicMilliseconds: () => clock.monotonicMilliseconds(),
      isEmergency: () => this._luaHost.cluState === CluState.emergency,
      log: udpLog,
    });
    const keyRing = new KeyRing(projectKey, Buffer.from(identity.pin, 'ascii'), (newProjectKey) => {
      saveIdentity(this._stateStore, identity, newProjectKey);
    });
    this._commandServer = new CommandServer({
      serialNumber: identity.serialNumber,
      macAddress: identity.macAddress,
      keyRing,
      setupWindow: this._setupWindow,
      lua: this._luaHost,
      tftp: {
        enable: (peerAddress) => this._startTftp(peerAddress),
        disable: () => this._stopTftp(),
      },
      localAddressTowards: (peerAddress) => this._localAddressTowards(peerAddress),
      storeRequestedAddress: (ipAddress, gatewayAddress) => this._storeRequestedAddress(ipAddress, gatewayAddress),
      writeDiagnosticPack: (localAddress) =>
        writeDiagnosticPack(resolve(options.rootDirectory, 'm'), identity, localAddress, false),
      // No TF-Bus master yet (TODO.md 3.12): as the firmware without a bus, rewrite CONFIG.JSON.
      refreshModules: () => this._writeConfigFiles(),
      send: (datagram, address, port) => this._send(datagram, address, port),
      log: udpLog,
    });
    this._remoteCallClient = new RemoteCallClient({
      projectKey: () => keyRing.projectKey,
      localAddressTowards: (peerAddress) => this._localAddressTowards(peerAddress),
      peerPort: options.port ?? COMMAND_PORT,
      log: udpLog,
    });
  }

  /** Serial number, MAC, PIN (console only, never log it) and device variant. */
  get identity(): DeviceIdentity {
    return this._identity;
  }

  /** Reopen the setup window for its duration (firmware: the setup button). */
  reopenSetupWindow(): void {
    this._setupWindow.reopen();
  }

  get luaHost(): LuaHost {
    return this._luaHost;
  }

  /** The vCLU log (console sink, history); its level is settable at run time. */
  get logger(): Logger {
    return this._logger;
  }

  async start(): Promise<void> {
    mkdirSync(this._aDriveDirectory, { recursive: true });
    this._writeConfigFiles(); // as the firmware at boot
    await this._remoteCallClient.start(); // before Lua: MAIN.LUA may call other CLUs at once
    await this._luaHost.start({ skipMainScript: this._luaBootLoop.begin() });
    this._luaBootSettleTimer = setTimeout(() => this._luaBootLoop.settle(), LUA_BOOT_LOOP_WINDOW_SECONDS * 1000);
    this._luaBootSettleTimer.unref();
    await this._bindSockets();
    this._setupWindow.arm();
    const port = this._options.port ?? COMMAND_PORT;
    this._serverLog.info(`VCLU listening on ${this._options.listenAddress ?? ALL_INTERFACES}:${port}`);
  }

  /** Stop serving, then halt Lua (the close hooks flush STORAGE.DAT). */
  async close(): Promise<void> {
    if (this._luaBootSettleTimer !== null) {
      clearTimeout(this._luaBootSettleTimer);
      this._luaBootLoop.settle(); // a clean shutdown ends a boot-loop streak
    }
    this._commandServer.close();
    this._remoteCallClient.close();
    this._stopTftp();
    this._commandSocket?.close();
    this._broadcastSocket?.close();
    this._commandSocket = null;
    this._broadcastSocket = null;
    await this._luaHost.halt();
  }

  private get _aDriveDirectory(): string {
    return resolve(this._options.rootDirectory, 'a');
  }

  private async _bindSockets(): Promise<void> {
    const port = this._options.port ?? COMMAND_PORT;
    const listenAddress = this._options.listenAddress ?? ALL_INTERFACES;
    this._commandSocket = await this._bindCommandSocket(listenAddress, port);
    this._commandSocket.setBroadcast(true);
    if (listenAddress !== ALL_INTERFACES) {
      // A socket bound to a unicast address gets no broadcasts (discovery): bind the broadcast
      // address of the same interface too.
      const listenBroadcastAddress = interfaceBroadcastAddress(listenAddress);
      if (listenBroadcastAddress === null) {
        this._serverLog.warning(`no interface with ${listenAddress}: discovery by broadcast is not received`);
      } else {
        this._broadcastSocket = await this._bindCommandSocket(listenBroadcastAddress, port);
      }
    }
  }

  private async _bindCommandSocket(address: string, port: number): Promise<dgram.Socket> {
    // No reuseAddr: a second vCLU on the same port fails to start instead of sharing the datagrams.
    const socket = dgram.createSocket('udp4');
    await bindSocket(socket, address, port);
    socket.on('message', (datagram, remoteInfo) => {
      void this._commandServer.handleDatagram(datagram, remoteInfo.address, remoteInfo.port);
    });
    socket.on('error', (error) => this._serverLog.error(`socket error: ${error.message}`));
    return socket;
  }

  private _localAddressTowards(peerAddress: string): string {
    const listenAddress = this._options.listenAddress ?? ALL_INTERFACES;
    if (listenAddress !== ALL_INTERFACES) return listenAddress;
    return localAddressTowards(peerAddress, this._options.localAddress);
  }

  private _send(datagram: Buffer, address: string, port: number): void {
    this._commandSocket?.send(datagram, port, address, (sendError) => {
      if (sendError) this._serverLog.error(`send to ${address}:${port} failed: ${sendError.message}`);
    });
  }

  /** Firmware: fopen failures are skipped; here they are logged and the caller goes on. */
  private _writeConfigFiles(): void {
    try {
      writeConfigFiles(this._aDriveDirectory, this._identity, this._options.extraModules ?? []);
    } catch (error) {
      this._serverLog.error(`cannot write the a:\\ config files: ${describeError(error)}`);
    }
  }

  private _storeRequestedAddress(ipAddress: string, gatewayAddress: string): boolean {
    try {
      this._stateStore.write(NETWORK_STATE_NAME, { ipAddress, gatewayAddress });
      return true;
    } catch (error) {
      this._serverLog.error(`cannot store the requested address: ${describeError(error)}`);
      return false;
    }
  }

  /** Serve TFTP to @p peerAddress only; a later request moves it to the new requester. */
  private async _startTftp(peerAddress: string): Promise<void> {
    if (this._tftpServer != null) {
      this._tftpServer.allowedPeerAddress = peerAddress;
      return;
    }
    this._tftpServer = new TFTPServer(this._options.rootDirectory, this._options.tftpPort, undefined, this._logger.tagged('tftp'));
    this._tftpServer.allowedPeerAddress = peerAddress;
    try {
      await this._tftpServer.start();
      this._serverLog.info(`TFTP server started on port ${this._tftpServer.port}`);
    } catch (error) {
      this._serverLog.error(`TFTP start error: ${describeError(error)}`);
      this._tftpServer = null;
    }
  }

  private _stopTftp(): void {
    this._tftpServer?.stop();
    this._tftpServer = null;
  }
}

function readClockOffset(stateStore: StateStore, serverLog: TaggedLogger): number {
  const clockState = stateStore.read(CLOCK_STATE_NAME, (error) => {
    serverLog.error(`${CLOCK_STATE_NAME} state unreadable, clock offset 0: ${error.message}`);
  }) as { offsetMilliseconds?: unknown } | undefined;
  const offsetMilliseconds = clockState?.offsetMilliseconds;
  return typeof offsetMilliseconds === 'number' && Number.isFinite(offsetMilliseconds) ? offsetMilliseconds : 0;
}

function writeClockOffset(stateStore: StateStore, offsetMilliseconds: number, serverLog: TaggedLogger): void {
  writeState(stateStore, CLOCK_STATE_NAME, { offsetMilliseconds }, serverLog);
}

function readTimeZoneIndex(stateStore: StateStore, serverLog: TaggedLogger): number {
  const timeState = stateStore.read(TIME_STATE_NAME, (error) => {
    serverLog.error(`${TIME_STATE_NAME} state unreadable, time zone 0: ${error.message}`);
  }) as { timeZoneIndex?: unknown } | undefined;
  const timeZoneIndex = timeState?.timeZoneIndex;
  return typeof timeZoneIndex === 'number' ? normalizeTimeZoneIndex(timeZoneIndex) : 0;
}

function writeState(stateStore: StateStore, stateName: string, value: unknown, serverLog: TaggedLogger): void {
  try {
    stateStore.write(stateName, value);
  } catch (error) {
    serverLog.error(`cannot store ${stateName}: ${describeError(error)}`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function bindSocket(socket: dgram.Socket, address: string, port: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    socket.once('error', rejectPromise);
    socket.bind({ address, port }, () => {
      socket.removeListener('error', rejectPromise);
      resolvePromise();
    });
  });
}

function interfaceBroadcastAddress(address: string): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    const addressInfo = addresses?.find((candidate) => candidate.family === 'IPv4' && candidate.address === address);
    if (addressInfo !== undefined) return broadcastAddress(addressInfo.address, addressInfo.netmask);
  }
  return null;
}
