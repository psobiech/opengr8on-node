/**
 * The CLU command protocol on UDP/1234 (port of udp_task / dispatch in main/udp_server.c): tries
 * each known key on a datagram, takes the first plaintext that is a request frame, and routes it.
 * Sockets stay outside (Server.ts): datagrams come in through handleDatagram, answers go out
 * through `send`, so the dispatch is testable without a network.
 *
 * Commands:
 * - req_discovery_clu (setup window): hash proof + temporary key, three copies 0 / 50 / 100 ms;
 * - req_set_clu_ip (setup window, also broadcast): see on_set_ip below for the vCLU deviation;
 * - req_set_key (setup window): new project key, answered under the NEW key;
 * - req_reset: resp_reset under the project key, soft reset (Lua reload);
 * - req:<ip>:<session>:<script>: Lua call, resp:<our ip>:<session>:<result>;
 * - project key only: req_start_ftp / req_diagnostic_refresh (setup window), req_refresh_modules,
 *   req_tftp_stop;
 * - any other `req…` plaintext: resp:ERROR. Anything else gets no answer: answering any plaintext
 *   with valid padding would make the CLU a CBC padding oracle.
 *
 * deviation: datagrams are dispatched concurrently; the firmware's single UDP task answers them
 * one after another (a req: waiting for Lua holds back the next datagram).
 */
import { CipherKey } from '../../CipherKey.js';
import { DiscoverCLUsCommand, hash as discoveryHash } from '../../commands/DiscoverCLUsCommand.js';
import { BUFFER_SIZE, IV_BYTES, KEY_BYTES, RANDOM_BYTES, RANDOM_ENCRYPTED_BYTES } from '../../constants.js';
import { randomBytes } from '../../util/random.js';
import type { TaggedLogger } from '../log/Logger.js';
import { KeyKind, type CandidateKey, type KeyRing } from './KeyRing.js';
import type { SetupWindow } from './SetupWindow.js';

/** Firmware LUA_CALL_TIMEOUT_MS: how long a req: call may wait for the Lua VM. */
export const LUA_CALL_TIMEOUT_MS = 3000;
/** Firmware DISCOVERY_REPLY_COPIES, the pause before each: the reply is idempotent, UDP may drop one. */
const DISCOVERY_REPLY_DELAYS_MS = [0, 50, 100];
/** Firmware DISCOVERY_QUEUE: discovery replies waiting to be sent. */
const DISCOVERY_QUEUE_LENGTH = 8;
/** Firmware udp_server_send_report: clientReport pushes carry no address and session. */
const REPORT_PREFIX = 'resp:0.0.0.0:00000000:';
/** Longest req_diagnostic_refresh session field the firmware accepts. */
const MAX_DIAGNOSTIC_SESSION_CHARACTERS = 16;
/** Plaintext offset of the command name in a keyed frame: enc(32) ':' iv(16) ':'. */
const KEYED_COMMAND_OFFSET = RANDOM_ENCRYPTED_BYTES + 1 + IV_BYTES + 1;
const IV_OFFSET = RANDOM_ENCRYPTED_BYTES + 1;
const ERROR_ANSWER = 'resp:ERROR';
const OK_ANSWER = 'resp:OK';
const COLON = 0x3a;

export interface CommandServerLua {
  /** One req: call; rejects when the VM does not answer in time. */
  call(expression: string, fromAddress: string, timeoutMs: number): Promise<string>;
  /** Soft reset: fresh VM, MAIN.LUA again. */
  reload(): void;
}

export interface CommandServerTftp {
  /** Serve TFTP to @p peerAddress only (firmware clu_tftp_enable(true, peer)). */
  enable(peerAddress: string): Promise<void>;
  disable(): void;
}

export interface CommandServerOptions {
  serialNumber: number;
  macAddress: string;
  keyRing: KeyRing;
  setupWindow: SetupWindow;
  lua: CommandServerLua;
  tftp: CommandServerTftp;
  /** Our address towards a peer: that of the interface it is reached through (firmware local_ip). */
  localAddressTowards(peerAddress: string): string;
  /**
   * req_set_clu_ip for our serial number: keep the requested static address (the vCLU cannot
   * re-address its host). False if it could not be stored.
   */
  storeRequestedAddress(ipAddress: string, gatewayAddress: string): boolean;
  /** Write m:\DIAGNOSTIC_PACK.JSON (firmware clu_diag_write): 0, or an error code. */
  writeDiagnosticPack(localAddress: string): number;
  /** req_refresh_modules: rescan the bus and rewrite a:\CONFIG.JSON (no bus: just rewrite it). */
  refreshModules(): void;
  /** Send an encrypted datagram from the command socket. */
  send(datagram: Buffer, address: string, port: number): void;
  log: TaggedLogger;
}

interface DecryptedRequest {
  plaintext: Buffer;
  /** Text up to the first NUL, as the firmware's string functions see it. */
  text: string;
  usedKey: CipherKey;
  usedKind: CandidateKey['kind'];
  setupWindowOpen: boolean;
  fromAddress: string;
  fromPort: number;
}

export class CommandServer {
  private _discoveryReplies: Promise<void> = Promise.resolve();
  private _queuedDiscoveryReplies = 0;
  private _closed = false;

  constructor(private readonly _options: CommandServerOptions) {}

  /** Firmware udp_task body: try the keys, dispatch the first request frame. */
  async handleDatagram(datagram: Buffer, fromAddress: string, fromPort: number): Promise<void> {
    if (this._closed) return;
    // The firmware receives into a BUF_SZ buffer: a longer datagram is cut and decrypts to nothing.
    const setupWindowOpen = this._options.setupWindow.isOpen();
    for (const candidate of datagram.length <= BUFFER_SIZE ? this._options.keyRing.candidateKeys(setupWindowOpen) : []) {
      // A wrong key can still pass the padding check (~1/256, and always when only the IV
      // differs: CBC then garbles block 1 only), so a key counts only if it yields a request.
      const plaintext = candidate.key.decrypt(datagram);
      if (plaintext === null || plaintext.length === 0 || !isRequestFrame(plaintext)) continue;
      try {
        await this._dispatch({
          plaintext,
          text: textUpToNul(plaintext),
          usedKey: candidate.key,
          usedKind: candidate.kind,
          setupWindowOpen,
          fromAddress,
          fromPort,
        });
      } catch (error) {
        this._options.log.error(`dispatch error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      }
      return;
    }
    this._options.log.warning(
      `${datagram.length} bytes from ${fromAddress}: no key yields a CLU request (wrong project key / PIN?)`,
    );
  }

  /** Firmware udp_server_send_report: `resp:0.0.0.0:00000000:<body>` under the project key. */
  sendReport(address: string, port: number, body: string): void {
    this._sendText(this._options.keyRing.projectKey, REPORT_PREFIX + body, address, port);
  }

  /** Stop answering; queued discovery copies are not sent any more. */
  close(): void {
    this._closed = true;
  }

  /** Firmware dispatch. */
  private async _dispatch(request: DecryptedRequest): Promise<void> {
    const { plaintext, text, usedKey, usedKind, setupWindowOpen, fromAddress } = request;
    const isBroadcast = usedKind === KeyKind.broadcast;
    const isProjectKey = usedKind === KeyKind.project;

    if (keyedCommandTail(plaintext, 'req_discovery_clu') !== null) {
      if (!setupWindowOpen) {
        this._logLocked('discovery', fromAddress); // no answer: the CLU stays invisible
        return;
      }
      this._options.setupWindow.latch(fromAddress);
      this._onDiscovery(request);
      return;
    }
    if (startsWithCommand(plaintext, 'req_set_clu_ip')) {
      if (!setupWindowOpen) {
        this._logLocked('req_set_clu_ip', fromAddress);
        if (!isBroadcast) this._answer(request, usedKey, ERROR_ANSWER);
        return;
      }
      this._onSetIp(request, isBroadcast);
      return;
    }
    if (isBroadcast) return;

    const setKeyTail = keyedCommandTail(plaintext, 'req_set_key');
    if (setKeyTail !== null) {
      if (!setupWindowOpen) {
        this._logLocked('req_set_key', fromAddress);
        this._answer(request, usedKey, ERROR_ANSWER);
        return;
      }
      this._onSetKey(request, setKeyTail);
      return;
    }
    if (startsWithCommand(plaintext, 'req_reset')) {
      this._onReset(request);
      return;
    }
    if (startsWithCommand(plaintext, 'req')) {
      await this._onLuaCall(request, isProjectKey || usedKind === KeyKind.temporary);
      return;
    }
    if (isProjectKey && !setupWindowOpen
      && (text === 'req_start_ftp' || startsWithCommand(plaintext, 'req_diagnostic_refresh'))) {
      this._logLocked('TFTP', fromAddress); // a session opened inside the window keeps running
      this._answer(request, usedKey, ERROR_ANSWER);
      return;
    }
    if (isProjectKey && text === 'req_start_ftp') {
      await this._options.tftp.enable(fromAddress); // only this host may transfer files
      this._answer(request, usedKey, OK_ANSWER);
      return;
    }
    if (isProjectKey && startsWithCommand(plaintext, 'req_diagnostic_refresh')) {
      await this._onDiagnosticRefresh(request);
      return;
    }
    // OM "Clear CLU": then it downloads a:\CONFIG.JSON and imports tfbusDevices (OM waits 30 s and
    // checks only the "resp_refresh_modules" prefix).
    if (isProjectKey && text.startsWith('req_refresh_modules')) {
      this._options.refreshModules();
      this._answer(request, usedKey, `resp_refresh_modules:${this._options.localAddressTowards(fromAddress)}`);
      return;
    }
    if (isProjectKey && text === 'req_tftp_stop') {
      this._options.tftp.disable();
      this._answer(request, usedKey, OK_ANSWER);
      return;
    }
    if (text.startsWith('req')) {
      this._options.log.warning(`unhandled from ${fromAddress}: ${text.slice(0, 48)}`);
      this._answer(request, usedKey, ERROR_ANSWER);
    }
  }

  /**
   * Firmware on_discovery: decrypt OM's random with the project key, hash it and encrypt the hash
   * with the temporary key. OM checks it against default_key(PIN it stores for this serial) + our
   * IV: a match ("known CLU") lets it re-key without asking for the PIN.
   */
  private _onDiscovery(request: DecryptedRequest): void {
    const encryptedRandom = request.plaintext.subarray(0, RANDOM_ENCRYPTED_BYTES);
    const requestIV = request.plaintext.subarray(IV_OFFSET, IV_OFFSET + IV_BYTES);
    let random = this._options.keyRing.projectKey.decrypt(encryptedRandom);
    if (random === null || random.length !== RANDOM_BYTES) {
      // OM encrypts the random with ITS project key: OM and this CLU disagree on the project key,
      // so OM's follow-up (set_clu_ip) will not decrypt either.
      this._options.log.warning('discovery: random not under our project key (OM has another project key)');
      random = randomBytes(RANDOM_BYTES);
    }
    const temporaryKey = this._options.keyRing.issueTemporaryKey();
    const reply = DiscoverCLUsCommand.response(
      temporaryKey.encrypt(discoveryHash(random)),
      temporaryKey.getIV(),
      this._options.serialNumber,
      this._options.macAddress,
    ).toBuffer();
    this._queueDiscoveryReply(CipherKey.DEFAULT_BROADCAST.withIV(Buffer.from(requestIV)), reply, request);
  }

  /** Firmware discovery_task: replies go out one discovery at a time; a full queue drops the request. */
  private _queueDiscoveryReply(replyKey: CipherKey, reply: Buffer, request: DecryptedRequest): void {
    if (this._queuedDiscoveryReplies >= DISCOVERY_QUEUE_LENGTH) {
      this._options.log.warning(`discovery from ${request.fromAddress} dropped (queue full)`);
      return;
    }
    this._queuedDiscoveryReplies++;
    // No TF-Bus master yet (TODO.md 3.12): as the firmware without a bus, nothing to rescan first.
    this._discoveryReplies = this._discoveryReplies
      .then(async () => {
        this._queuedDiscoveryReplies--;
        for (const delayMs of DISCOVERY_REPLY_DELAYS_MS) {
          if (delayMs > 0) await delay(delayMs);
          this._send(replyKey, reply, request.fromAddress, request.fromPort);
        }
        this._options.log.info(`discovery from ${request.fromAddress} (${DISCOVERY_REPLY_DELAYS_MS.length} replies)`);
      })
      .catch((error: unknown) => this._options.log.error(`discovery reply: ${String(error)}`));
  }

  /**
   * `req_set_clu_ip:<sn hex>:<ip>:<gateway>`.
   * deviation: the firmware stores the address as static and re-addresses its interface. A vCLU
   * cannot re-address its host: the request is stored, and confirmed only when the address is
   * already ours towards the requester; any other address is refused with resp:ERROR.
   */
  private _onSetIp(request: DecryptedRequest, isBroadcast: boolean): void {
    const match = /^req_set_clu_ip:\s*(?:0x)?([0-9a-f]+):([^:]{1,15})(?::\s*(\S{1,15}))?/i.exec(request.text);
    if (match === null || Number.parseInt(match[1], 16) !== this._options.serialNumber) {
      if (!isBroadcast) this._answer(request, request.usedKey, ERROR_ANSWER);
      return;
    }
    const [, , ipAddress, gatewayAddress = ''] = match;
    const currentAddress = this._options.localAddressTowards(request.fromAddress);
    if (!this._options.storeRequestedAddress(ipAddress, gatewayAddress)) {
      this._answer(request, request.usedKey, ERROR_ANSWER);
      return;
    }
    if (ipAddress !== currentAddress) {
      this._options.log.warning(
        `IP change ${currentAddress} -> ${ipAddress} (gw ${gatewayAddress}) requested by ${request.fromAddress}: `
        + 'a vCLU cannot re-address its host, refused (stored)',
      );
      this._answer(request, request.usedKey, ERROR_ANSWER);
      return;
    }
    const serialNumberHex = this._options.serialNumber.toString(16).padStart(8, '0');
    this._answer(request, request.usedKey, `resp_set_clu_ip:${serialNumberHex}:${ipAddress}`);
  }

  /** Firmware on_set_key: OM sends it under the old (or PIN) key but decrypts the answer with the NEW key. */
  private _onSetKey(request: DecryptedRequest, tail: Buffer): void {
    if (tail.length < KEY_BYTES) {
      this._answer(request, request.usedKey, ERROR_ANSWER);
      return;
    }
    const newProjectKey = new CipherKey(
      Buffer.from(tail.subarray(0, KEY_BYTES)),
      Buffer.from(request.plaintext.subarray(IV_OFFSET, IV_OFFSET + IV_BYTES)),
    );
    this._options.keyRing.setProjectKey(newProjectKey);
    this._answer(request, newProjectKey, OK_ANSWER);
    this._options.log.info(`project key set by ${request.fromAddress}`);
  }

  /** Answer under the project key (whatever key the request came under), then the soft reset. */
  private _onReset(request: DecryptedRequest): void {
    const localAddress = this._options.localAddressTowards(request.fromAddress);
    this._answer(request, this._options.keyRing.projectKey, `resp_reset:${localAddress}`);
    this._options.log.warning('reset requested');
    this._options.setupWindow.unlatch(); // ends a window held open by discovery
    this._options.lua.reload();
  }

  /**
   * Firmware on_lua: `req:<ip>:<session>:<script>[\r\n]` → `resp:<our ip>:<session>:<value>`.
   * Unprivileged keys (neither project nor temporary) may only run checkAlive().
   */
  private async _onLuaCall(request: DecryptedRequest, privileged: boolean): Promise<void> {
    const sessionSeparator = request.text.indexOf(':', 4);
    const scriptSeparator = sessionSeparator < 0 ? -1 : request.text.indexOf(':', sessionSeparator + 1);
    if (scriptSeparator < 0) return;
    const sessionId = parseSessionId(request.text.slice(sessionSeparator + 1, scriptSeparator));
    const script = request.text.slice(scriptSeparator + 1).replace(/[\r\n]+$/, '');
    const isCheckAlive = script.toLowerCase() === 'checkalive()';
    if (!privileged && !isCheckAlive) {
      this._answer(request, request.usedKey, ERROR_ANSWER);
      return;
    }
    let resultText: string;
    try {
      resultText = await this._options.lua.call(script, request.fromAddress, LUA_CALL_TIMEOUT_MS);
    } catch {
      if (!isCheckAlive) this._options.log.warning(`lua call timed out: ${script}`);
      resultText = isCheckAlive ? 'false' : 'nil'; // checkAlive(): runtime busy / not ready
    }
    const localAddress = this._options.localAddressTowards(request.fromAddress);
    const sessionHex = sessionId.toString(16).padStart(8, '0');
    this._answer(request, request.usedKey, `resp:${localAddress}:${sessionHex}:${resultText}`);
  }

  /**
   * `req_diagnostic_refresh:<ip>:<session>` → `resp_diagnostic_refresh:<session>:OK|ERROR:<n>`;
   * then OM fetches m:\DIAGNOSTIC_PACK.JSON over TFTP.
   */
  private async _onDiagnosticRefresh(request: DecryptedRequest): Promise<void> {
    const sessionField = request.text.slice(request.text.lastIndexOf(':') + 1);
    if (sessionField.length > MAX_DIAGNOSTIC_SESSION_CHARACTERS) return;
    const errorCode = this._options.writeDiagnosticPack(this._options.localAddressTowards(request.fromAddress));
    if (errorCode === 0) await this._options.tftp.enable(request.fromAddress); // OM downloads right after
    const session = sessionField.replace(/[\r\n].*$/s, '');
    this._answer(request, request.usedKey, `resp_diagnostic_refresh:${session}:${errorCode === 0 ? 'OK' : `ERROR:${errorCode}`}`);
  }

  private _logLocked(what: string, fromAddress: string): void {
    this._options.log.warning(`${what} from ${fromAddress} refused: setup window closed (restart the vCLU)`);
  }

  private _answer(request: DecryptedRequest, key: CipherKey, text: string): void {
    this._sendText(key, text, request.fromAddress, request.fromPort);
  }

  private _sendText(key: CipherKey, text: string, address: string, port: number): void {
    this._send(key, Buffer.from(text, 'utf8'), address, port);
  }

  private _send(key: CipherKey, plaintext: Buffer, address: string, port: number): void {
    if (this._closed) return;
    this._options.send(key.encrypt(plaintext), address, port);
  }
}

/** Firmware request_frame: `req:…`, `req_…`, or a keyed discovery / set_key. */
function isRequestFrame(plaintext: Buffer): boolean {
  return startsWithCommand(plaintext, 'req')
    || plaintext.subarray(0, 4).toString('latin1') === 'req_'
    || keyedCommandTail(plaintext, 'req_discovery_clu') !== null
    || keyedCommandTail(plaintext, 'req_set_key') !== null;
}

/** Firmware starts(): the plaintext begins with `<command>:`. */
function startsWithCommand(plaintext: Buffer, command: string): boolean {
  return plaintext.length > command.length
    && plaintext.subarray(0, command.length).toString('latin1') === command
    && plaintext[command.length] === COLON;
}

/**
 * Firmware keyed_cmd: `enc(32) ':' iv(16) ':' <command> ':' tail` (discovery, set_key); the bytes
 * after `<command>:`, or null when the plaintext is not that command.
 */
function keyedCommandTail(plaintext: Buffer, command: string): Buffer | null {
  const tailOffset = KEYED_COMMAND_OFFSET + command.length + 1;
  if (plaintext.length < tailOffset || plaintext[RANDOM_ENCRYPTED_BYTES] !== COLON || plaintext[IV_OFFSET + IV_BYTES] !== COLON
    || plaintext.subarray(KEYED_COMMAND_OFFSET, KEYED_COMMAND_OFFSET + command.length).toString('latin1') !== command
    || plaintext[tailOffset - 1] !== COLON) {
    return null;
  }
  return plaintext.subarray(tailOffset);
}

function textUpToNul(plaintext: Buffer): string {
  const nulIndex = plaintext.indexOf(0);
  return plaintext.subarray(0, nulIndex < 0 ? plaintext.length : nulIndex).toString('utf8');
}

/** strtoul(text, NULL, 16) on a 32-bit CLU: leading hex digits, 0 without any, saturated. */
function parseSessionId(text: string): number {
  const digits = /^\s*(?:0x)?([0-9a-f]+)/i.exec(text)?.[1];
  if (digits === undefined) return 0;
  const value = BigInt(`0x${digits}`);
  return value > 0xffffffffn ? 0xffffffff : Number(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
