/**
 * Outgoing Lua calls to other CLUs (port of remote_task / remote_call in main/udp_server.c):
 * OM.LUA's `CLUxxx:execute(0, "script")`. All CLUs of a project share the project key. Calls go
 * out one at a time from one ephemeral socket as `req:<our ip>:<session>:<script>`; the peer
 * answers to that socket with `resp:<ip>:<session>:<result>`, matched by host and session.
 */
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import type { CipherKey } from '../../CipherKey.js';
import { BUFFER_SIZE, COMMAND_PORT } from '../../constants.js';
import type { TaggedLogger } from '../log/Logger.js';

/** Firmware REMOTE_TIMEOUT_MS. */
export const REMOTE_CALL_TIMEOUT_MS = 1500;
/** Firmware: the request is formatted into a BUF_SZ buffer; longer ones are not sent. */
const MAX_REQUEST_CHARACTERS = BUFFER_SIZE - 1;

export interface RemoteCallClientOptions {
  /** The current project key (it changes with req_set_key). */
  projectKey(): CipherKey;
  /** Our address towards the peer, for the req: header. */
  localAddressTowards(peerAddress: string): string;
  /** The peers' command port (default 1234: every CLU listens there). */
  peerPort?: number;
  timeoutMs?: number;
  log: TaggedLogger;
}

interface ActiveCall {
  ipAddress: string;
  sessionHex: string;
  finish(resultText: string | null): void;
}

export class RemoteCallClient {
  private _socket: dgram.Socket | null = null;
  private _calls: Promise<void> = Promise.resolve();
  private _activeCall: ActiveCall | null = null;

  constructor(private readonly _options: RemoteCallClientOptions) {}

  /** Bind the ephemeral socket. Without it (bind failed, closed) every call answers null. */
  async start(): Promise<void> {
    const socket = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind({ address: '0.0.0.0', port: 0 }, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    socket.on('message', (datagram, remoteInfo) => this._onDatagram(datagram, remoteInfo.address));
    socket.on('error', (error) => this._options.log.warning(`remote: socket error: ${error.message}`));
    this._socket = socket;
  }

  /** Run @p script on the CLU at @p ipAddress: its result text, null without an answer. */
  call(ipAddress: string, script: string): Promise<string | null> {
    const result = this._calls.then(() => this._callNow(ipAddress, script));
    this._calls = result.then(() => undefined);
    return result;
  }

  close(): void {
    this._socket?.close();
    this._socket = null;
    this._activeCall?.finish(null);
  }

  private _callNow(ipAddress: string, script: string): Promise<string | null> {
    const socket = this._socket;
    if (socket === null) return Promise.resolve(null);
    const sessionHex = randomBytes(4).toString('hex');
    const request = `req:${this._options.localAddressTowards(ipAddress)}:${sessionHex}:${script}`;
    if (Buffer.byteLength(request) > MAX_REQUEST_CHARACTERS) {
      this._options.log.warning('remote script too long');
      return Promise.resolve(null);
    }
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this._options.log.warning(`remote ${ipAddress}: no response to ${script}`);
        finish(null);
      }, this._options.timeoutMs ?? REMOTE_CALL_TIMEOUT_MS);
      const finish = (resultText: string | null): void => {
        clearTimeout(timer);
        this._activeCall = null;
        resolve(resultText);
      };
      this._activeCall = { ipAddress, sessionHex, finish };
      const datagram = this._options.projectKey().encrypt(Buffer.from(request));
      socket.send(datagram, this._options.peerPort ?? COMMAND_PORT, ipAddress, (sendError) => {
        if (!sendError) return;
        this._options.log.warning(`remote ${ipAddress}: send failed: ${sendError.message}`);
        finish(null);
      });
    });
  }

  /** Firmware remote_call receive loop: only the peer's `resp:<ip>:<our session>:` counts. */
  private _onDatagram(datagram: Buffer, fromAddress: string): void {
    const activeCall = this._activeCall;
    if (activeCall === null || fromAddress !== activeCall.ipAddress) return;
    const plaintext = this._options.projectKey().decrypt(datagram);
    if (plaintext === null || plaintext.length === 0) return;
    const text = plaintext.toString('utf8');
    const sessionSeparator = text.startsWith('resp:') ? text.indexOf(':', 5) : -1;
    if (sessionSeparator < 0
      || text.slice(sessionSeparator + 1, sessionSeparator + 9).toLowerCase() !== activeCall.sessionHex
      || text[sessionSeparator + 9] !== ':') {
      return;
    }
    activeCall.finish(text.slice(sessionSeparator + 10));
  }
}
