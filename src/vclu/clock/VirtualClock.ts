/**
 * The vCLU's wall clock: host clock + offset. SetDateTime (local CLU method 2) moves the offset,
 * never the host clock; the host clock stays authoritative (NTP of the host). Firmware
 * counterpart: settimeofday + RTC write-back in clu_lua.c / main/clu_time.c.
 *
 * Pure state (no timers, no I/O), so the Lua worker and the main thread each hold one and keep
 * the offsets equal through messages; tests inject the host clock.
 */
export interface HostClock {
  /** Milliseconds since the epoch (Date.now). */
  wallMilliseconds(): number;
  /** Monotonic milliseconds (performance.now). */
  monotonicMilliseconds(): number;
}

export const SYSTEM_HOST_CLOCK: HostClock = {
  wallMilliseconds: () => Date.now(),
  monotonicMilliseconds: () => performance.now(),
};

export class VirtualClock {
  constructor(
    private _offsetMilliseconds = 0,
    private readonly _hostClock: HostClock = SYSTEM_HOST_CLOCK,
  ) {}

  /** Virtual wall clock minus host wall clock. */
  get offsetMilliseconds(): number {
    return this._offsetMilliseconds;
  }

  set offsetMilliseconds(offsetMilliseconds: number) {
    if (!Number.isFinite(offsetMilliseconds)) throw new RangeError(`clock offset must be finite: ${offsetMilliseconds}`);
    this._offsetMilliseconds = offsetMilliseconds;
  }

  wallMilliseconds(): number {
    return this._hostClock.wallMilliseconds() + this._offsetMilliseconds;
  }

  /** Seconds since the epoch with the fraction (os.time truncates). */
  wallSeconds(): number {
    return this.wallMilliseconds() / 1000;
  }

  /** SetDateTime: from now on the wall clock reads @p epochSeconds and runs on with the host. */
  setWallSeconds(epochSeconds: number): void {
    this.offsetMilliseconds = epochSeconds * 1000 - this._hostClock.wallMilliseconds();
  }

  /** Not affected by the offset or by host clock jumps (Uptime, timeouts). */
  monotonicMilliseconds(): number {
    return this._hostClock.monotonicMilliseconds();
  }
}
