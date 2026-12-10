import dgram from 'node:dgram';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { TFTPServer } from './TFTPServer.js';
import { LuaHost } from './runtime/LuaHost.js';
import { VirtualClock } from './clock/VirtualClock.js';
import { StateStore } from './config/StateStore.js';
import { Logger, type TaggedLogger } from './log/Logger.js';

import { CipherKey } from '../CipherKey.js';
import { DiscoverCLUsCommand, hash as discoverHash } from '../commands/DiscoverCLUsCommand.js';
import { SetIpCommand } from '../commands/SetIpCommand.js';
import { SetKeyCommand } from '../commands/SetKeyCommand.js';
import { ResetCommand } from '../commands/ResetCommand.js';
import { LuaScriptCommand } from '../commands/LuaScriptCommand.js';
import { StartTFTPdCommand } from '../commands/StartTFTPdCommand.js';
import { StopTFTPdCommand } from '../commands/StopTFTPdCommand.js';
import { GenerateMeasurementsCommand, RESPONSE_OK } from '../commands/GenerateMeasurementsCommand.js';
import { ErrorCommand } from '../commands/ErrorCommand.js';
import { COMMAND_PORT } from '../constants.js';

/** Firmware udp_server.c LUA_CALL_TIMEOUT_MS: how long a req: call may wait for the Lua VM. */
const LUA_CALL_TIMEOUT_MS = 3000;
/** Firmware udp_server_send_report: clientReport pushes carry no address and session. */
const REPORT_ADDRESS = '0.0.0.0';
const REPORT_SESSION_ID = 0;
/** runtime/state/clock.json: the virtual clock offset (SetDateTime survives a restart, as the RTC). */
const CLOCK_STATE_NAME = 'clock';

export interface ServerOptions {
  rootDirectory: string;
  /** runtime/state: what NVS / the RTC keep on the ESP32 (StateStore). */
  stateDirectory: string;
  localAddress: string;
  port?: number;
  serialNumber: number;
  macAddress: string;
  projectKey: Buffer;
  projectIV: Buffer;
  deviceIV?: Buffer;
  /** Device PIN (8 ASCII characters); the temporary key after discovery is derived from it. */
  pin: Buffer;
  privateKey?: Buffer;
}

export class Server {
  private readonly _opts: ServerOptions;
  private readonly _luaHost: LuaHost;
  private readonly _logger: Logger;
  private readonly _serverLog: TaggedLogger;
  private _projectCipherKey: InstanceType<typeof CipherKey>;
  private _temporaryIV: Buffer | null = null;
  private _unicastKeys: InstanceType<typeof CipherKey>[];
  private _broadcastKeys: InstanceType<typeof CipherKey>[];

  private _broadcastSocket: dgram.Socket | null = null;
  private _commandSocket: dgram.Socket | null = null;
  private _responseSocket: dgram.Socket | null = null;
  private _tftpServer: TFTPServer | null = null;

  private _closed = false;

  constructor(opts: ServerOptions) {
    this._opts = opts;
    this._projectCipherKey = new CipherKey(opts.projectKey, opts.projectIV);
    this._unicastKeys = [this._projectCipherKey];
    this._broadcastKeys = [CipherKey.DEFAULT_BROADCAST, this._projectCipherKey];

    const stateStore = new StateStore(opts.stateDirectory);
    const clock = new VirtualClock();
    this._logger = new Logger({ wallMilliseconds: () => clock.wallMilliseconds() });
    this._serverLog = this._logger.tagged('server');
    clock.offsetMilliseconds = readClockOffset(stateStore, this._serverLog);
    // Lua runs MAIN.LUA from a:\ (firmware CLU_FS_ROOT "/a"), EMERGNCY.LUA after a failure.
    this._luaHost = new LuaHost({
      aDriveDirectory: resolve(opts.rootDirectory, 'a'),
      serialNumber: opts.serialNumber,
      clock,
      logger: this._logger,
      onReport: (address, port, body) => this._sendReport(address, port, body),
      onClockSet: (offsetMilliseconds) => writeClockOffset(stateStore, offsetMilliseconds, this._serverLog),
    });
  }

  get luaHost(): LuaHost {
    return this._luaHost;
  }

  /** The vCLU log (console sink, history); its level is settable at run time. */
  get logger(): Logger {
    return this._logger;
  }

  async start(): Promise<void> {
    await this._luaHost.start();
    await this._bindSockets();
    this._serverLog.info(`VCLU listening on ${this._opts.localAddress}:${this._opts.port ?? COMMAND_PORT}`);
  }

  private async _bindSockets(): Promise<void> {
    this._broadcastSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this._commandSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this._responseSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    await bindSocket(this._broadcastSocket, '0.0.0.0', this._opts.port ?? COMMAND_PORT);
    this._broadcastSocket.setBroadcast(true);

    await bindSocket(this._commandSocket, this._opts.localAddress, this._opts.port ?? COMMAND_PORT);

    await bindSocket(this._responseSocket, this._opts.localAddress, 0);

    this._broadcastSocket.on('message', (msg, rinfo) =>
      this._handleIncoming(msg, rinfo.address, rinfo.port, true),
    );
    this._commandSocket.on('message', (msg, rinfo) =>
      this._handleIncoming(msg, rinfo.address, rinfo.port, false),
    );
  }

  private _handleIncoming(
    encrypted: Buffer,
    fromAddress: string,
    fromPort: number,
    isBroadcast: boolean,
  ): void {
    const keys = isBroadcast ? this._broadcastKeys : this._unicastKeys;

    for (const key of keys) {
      // A wrong key can still pass the padding check (~1/256, and always when only the IV
      // differs: CBC then garbles block 1 only), so a key counts only if it yields a request
      // (firmware udp_server.c request_frame).
      const decrypted: Buffer | null = key.decrypt(encrypted);
      if (decrypted == null || !isRequestFrame(decrypted)) continue;

      void this._dispatch(decrypted, fromAddress, fromPort, isBroadcast, key);
      return;
    }
  }

  private async _dispatch(
    buf: Buffer,
    fromAddr: string,
    fromPort: number,
    isBroadcast: boolean,
    usedKey: InstanceType<typeof CipherKey>,
  ): Promise<void> {
    try {
      // DiscoverCLU (broadcast only)
      if (DiscoverCLUsCommand.requestMatches(buf)) {
        const cmd = DiscoverCLUsCommand.requestFromBuffer(buf);
        if (cmd) {
          const resp = this._onDiscover(cmd);
          if (resp) this._sendEncrypted(resp.key, resp.cmd.toBuffer(), fromAddr, fromPort);
          return;
        }
      }

      // SetIP — both broadcast and unicast
      if (SetIpCommand.requestMatches(buf)) {
        const cmd = SetIpCommand.requestFromBuffer(buf);
        if (cmd) {
          const resp = this._onSetIp(cmd, isBroadcast, usedKey);
          if (resp) this._sendEncrypted(resp.key, resp.cmd.toBuffer(), fromAddr, fromPort);
          return;
        }
      }

      if (isBroadcast) return; // no further unicast-only commands on broadcast

      // SetKey
      if (SetKeyCommand.requestMatches(buf)) {
        const cmd = SetKeyCommand.requestFromBuffer(buf);
        if (cmd) {
          const resp = this._onSetKey(cmd, usedKey);
          if (resp) this._sendEncrypted(resp.key, resp.cmd.toBuffer(), fromAddr, fromPort);
          return;
        }
      }

      // Reset
      if (ResetCommand.requestMatches(buf)) {
        const cmd = ResetCommand.requestFromBuffer(buf);
        if (cmd) {
          const resp = this._onReset();
          if (resp) this._sendEncrypted(resp.key, resp.cmd.toBuffer(), fromAddr, fromPort);
          this._luaHost.reload();
          return;
        }
      }

      // LuaScript
      if (LuaScriptCommand.requestMatches(buf)) {
        const cmd = LuaScriptCommand.requestFromBuffer(buf);
        if (cmd) {
          await this._onLuaScript(cmd, fromAddr, fromPort, usedKey);
          return;
        }
      }

      // TFTP / Measurements — only with project key
      if (usedKey === this._projectCipherKey) {
        if (StartTFTPdCommand.requestMatches(buf)) {
          await this._startTftp();
          this._sendEncrypted(usedKey, StartTFTPdCommand.response().toBuffer(), fromAddr, fromPort);
          return;
        }
        if (StopTFTPdCommand.requestMatches(buf)) {
          this._stopTftp();
          this._sendEncrypted(usedKey, StopTFTPdCommand.response().toBuffer(), fromAddr, fromPort);
          return;
        }
        if (GenerateMeasurementsCommand.requestMatches(buf)) {
          const cmd = GenerateMeasurementsCommand.requestFromBuffer(buf);
          if (cmd) {
            await this._startTftp();
            const resp = GenerateMeasurementsCommand.response(
              this._opts.localAddress,
              cmd.sessionId,
              RESPONSE_OK,
            );
            this._sendEncrypted(this._projectCipherKey, resp.toBuffer(), fromAddr, fromPort);
            return;
          }
        }
      }

      // Unknown — send error
      this._sendEncrypted(usedKey, ErrorCommand.response().toBuffer(), fromAddr, fromPort);
    } catch (error) {
      this._serverLog.error(`dispatch error: ${describeError(error)}`);
    }
  }

  private _onDiscover(cmd: { encrypted: Buffer; iv: Buffer }) {
    const decrypted = this._projectCipherKey.decrypt(cmd.encrypted);
    const hash = discoverHash(decrypted ?? nodeRandomBytes(30));
    const tempKey = this._generateTemporaryKey();
    const responseEncrypted = tempKey.encrypt(hash);

    return {
      key: CipherKey.DEFAULT_BROADCAST.withIV(cmd.iv),
      cmd: DiscoverCLUsCommand.response(
        responseEncrypted,
        tempKey.getIV(),
        this._opts.serialNumber,
        this._opts.macAddress,
      ),
    };
  }

  private _generateTemporaryKey(): InstanceType<typeof CipherKey> {
    if (this._temporaryIV == null) {
      this._temporaryIV = nodeRandomBytes(16);
    }
    // Firmware on_discovery: the temporary key is the device key default_key(PIN) with a fresh
    // IV. OM checks the discovery hash against it ("known CLU") and may re-key under it.
    const tempKey = CipherKey.getInitialCipherKey(this._temporaryIV, this._opts.pin);
    this._unicastKeys = [tempKey, this._projectCipherKey];
    this._broadcastKeys = [CipherKey.DEFAULT_BROADCAST, tempKey, this._projectCipherKey];
    this._persistKeys();
    return tempKey;
  }

  private _onSetIp(
    cmd: { serialNumber: number; ipAddress: string },
    isBroadcast: boolean,
    usedKey: InstanceType<typeof CipherKey>,
  ) {
    if (cmd.serialNumber === this._opts.serialNumber) {
      if (cmd.ipAddress === this._opts.localAddress) {
        return {
          key: usedKey,
          cmd: SetIpCommand.response(this._opts.serialNumber, this._opts.localAddress),
        };
      }
    }
    if (isBroadcast) return null;
    return { key: usedKey, cmd: ErrorCommand.response() };
  }

  private _onSetKey(
    cmd: { key: Buffer; iv: Buffer },
    _oldKey: InstanceType<typeof CipherKey>,
  ) {
    const newKey = new CipherKey(cmd.key, cmd.iv);
    this._temporaryIV = null;
    this._projectCipherKey = newKey;
    this._unicastKeys = [newKey];
    this._broadcastKeys = [CipherKey.DEFAULT_BROADCAST, newKey];
    this._persistKeys();
    // OM decrypts the set_key answer with the NEW key (com.grenton.om.commands.clu.G).
    return { key: newKey, cmd: SetKeyCommand.response() };
  }

  private _onReset() {
    this._unicastKeys = [this._projectCipherKey];
    return { key: this._projectCipherKey, cmd: ResetCommand.response(this._opts.localAddress) };
  }

  private async _onLuaScript(
    cmd: { script: string; sessionId: number; ipAddress: string },
    fromAddr: string,
    fromPort: number,
    usedKey: InstanceType<typeof CipherKey>,
  ): Promise<void> {
    const script = cmd.script;
    const isCheckAlive = script.toLowerCase() === 'checkalive()';

    // Only allow checkAlive() for non-project keys
    if (usedKey !== this._projectCipherKey && usedKey !== this._unicastKeys[0]) {
      if (!isCheckAlive) {
        this._sendEncrypted(usedKey, ErrorCommand.response().toBuffer(), fromAddr, fromPort);
        return;
      }
    }

    // Firmware on_lua: no answer from the Lua VM in time -> "false" for checkAlive() (runtime busy /
    // not ready), "nil" for anything else.
    const returnStr = await this._luaHost.call(script, fromAddr, LUA_CALL_TIMEOUT_MS)
      .catch(() => (isCheckAlive ? 'false' : 'nil'));

    const response = LuaScriptCommand.response(this._opts.localAddress, cmd.sessionId, returnStr);
    this._sendEncrypted(usedKey, response.toBuffer(), fromAddr, fromPort);
  }

  /** Firmware udp_server_send_report: `resp:0.0.0.0:00000000:<body>` under the project key. */
  private _sendReport(address: string, port: number, body: string): void {
    const cmd = LuaScriptCommand.response(REPORT_ADDRESS, REPORT_SESSION_ID, body);
    this._sendEncrypted(this._projectCipherKey, cmd.toBuffer(), address, port);
  }

  private _sendEncrypted(
    key: InstanceType<typeof CipherKey>,
    buf: Buffer,
    address: string,
    port: number,
  ): void {
    if (this._responseSocket == null || this._closed) return;
    const encrypted: Buffer = key.encrypt(buf);
    this._responseSocket.send(encrypted, port, address, (err) => {
      if (err) this._serverLog.error(`send error: ${describeError(err)}`);
    });
  }

  private _persistKeys(): void {
    try {
      // keys.json lives one level above rootDirectory (i.e., in runtimeDirectory)
      const dir = resolve(this._opts.rootDirectory, '..');
      mkdirSync(dir, { recursive: true });
      const keysPath = resolve(dir, 'keys.json');
      const data = {
        key:       this._projectCipherKey.getSecretKey().toString('base64'),
        iv:        this._projectCipherKey.getIV().toString('base64'),
        defaultIV: (this._opts.deviceIV ?? this._projectCipherKey.getIV()).toString('base64'),
        pin:       this._opts.pin.toString('base64'),
      };
      writeFileSync(keysPath, JSON.stringify(data), 'utf8');
    } catch (error) {
      this._serverLog.error(`persist keys error: ${describeError(error)}`);
    }
  }

  /** Load persisted keys from disk (optional, call before start()). */
  static loadKeys(keysPath: string): Partial<Pick<ServerOptions, 'projectKey' | 'projectIV'>> {
    if (!existsSync(keysPath)) return {};
    try {
      const data = JSON.parse(readFileSync(keysPath, 'utf8')) as {
        key?: string; iv?: string;
        projectKey?: string; projectIV?: string;
      };
      const result: Partial<Pick<ServerOptions, 'projectKey' | 'projectIV'>> = {};
      // Support both Java format (key/iv) and legacy Node format (projectKey/projectIV)
      const key = data.key ?? data.projectKey;
      const iv = data.iv ?? data.projectIV;
      if (key) result.projectKey = Buffer.from(key, 'base64');
      if (iv) result.projectIV  = Buffer.from(iv, 'base64');
      return result;
    } catch {
      return {};
    }
  }

  private async _startTftp(): Promise<void> {
    if (this._tftpServer != null) return;
    this._tftpServer = new TFTPServer(this._opts.rootDirectory, undefined, undefined, this._logger.tagged('tftp'));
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

  /** Stop serving, then halt Lua (the close hooks flush STORAGE.DAT). */
  async close(): Promise<void> {
    this._closed = true;
    this._stopTftp();
    this._broadcastSocket?.close();
    this._commandSocket?.close();
    this._responseSocket?.close();
    await this._luaHost.halt();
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
  try {
    stateStore.write(CLOCK_STATE_NAME, { offsetMilliseconds });
  } catch (error) {
    serverLog.error(`cannot store the clock offset: ${describeError(error)}`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** Port of firmware udp_server.c request_frame: `req…`, or a keyed discovery / set_key. */
function isRequestFrame(decrypted: Buffer): boolean {
  return decrypted.subarray(0, 3).toString('latin1') === 'req'
    || DiscoverCLUsCommand.requestMatches(decrypted)
    || SetKeyCommand.requestMatches(decrypted);
}

function bindSocket(socket: dgram.Socket, address: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind({ address, port }, () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });
}
