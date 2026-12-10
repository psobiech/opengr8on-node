/**
 * The setup window (port of setup_window_open / udp_server_net_up in main/udp_server.c):
 * discovery, re-keying (req_set_key, anything under the temporary key), req_set_clu_ip and
 * opening TFTP (req_start_ftp, req_diagnostic_refresh) are accepted only while it is open.
 *
 * - 0 seconds: always open (firmware CLU_SETUP_WINDOW_S default).
 * - Open, not counting, until arm() (firmware: the first IP); then for durationSeconds.
 * - A discovery answered inside it latches it open until the next req_reset.
 * - Open with no time limit while the Lua runtime is in emergency mode (MAIN.LUA failed, so the
 *   project must be uploaded again).
 */
import type { TaggedLogger } from '../log/Logger.js';

export interface SetupWindowOptions {
  durationSeconds: number;
  /** Monotonic milliseconds (VirtualClock.monotonicMilliseconds). */
  monotonicMilliseconds(): number;
  /** The Lua runtime is in emergency mode. */
  isEmergency(): boolean;
  log: TaggedLogger;
}

export class SetupWindow {
  private _closesAtMilliseconds = Number.POSITIVE_INFINITY;
  private _armed = false;
  private _latched = false;
  private _wasOpen = true;

  constructor(private readonly _options: SetupWindowOptions) {}

  /** Start counting (firmware udp_server_net_up: once; a later call does not reopen it). */
  arm(): void {
    if (this._options.durationSeconds <= 0 || this._armed) return;
    this._armed = true;
    this._closesAtMilliseconds = this._options.monotonicMilliseconds() + this._options.durationSeconds * 1000;
    this._options.log.warning(`setup window: discovery / keys / TFTP open for ${this._options.durationSeconds} s`);
  }

  /** Open it again for durationSeconds (firmware: the setup button; here SIGUSR1 / MCP). */
  reopen(): void {
    if (this._options.durationSeconds <= 0) return;
    this._closesAtMilliseconds = this._options.monotonicMilliseconds() + this._options.durationSeconds * 1000;
    this._options.log.warning(`setup window reopened: discovery / keys / TFTP open for ${this._options.durationSeconds} s`);
  }

  isOpen(): boolean {
    if (this._options.durationSeconds <= 0) return true;
    const open = this._latched || this._options.isEmergency()
      || this._options.monotonicMilliseconds() < this._closesAtMilliseconds;
    if (this._wasOpen && !open) {
      this._options.log.warning('setup window closed: discovery / keys / TFTP refused until it is reopened (SIGUSR1) or a restart');
    }
    this._wasOpen = open;
    return open;
  }

  /** A discovery answered inside the window keeps it open until the next reset. */
  latch(fromAddress: string): void {
    if (this._latched || this._options.durationSeconds <= 0) return;
    this._latched = true;
    this._options.log.warning(`discovery from ${fromAddress}: setup window held open until a reset`);
  }

  /** req_reset ends the latch; the timed window is not re-armed. */
  unlatch(): void {
    this._latched = false;
  }
}
