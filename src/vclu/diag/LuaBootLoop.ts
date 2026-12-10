/**
 * Lua boot-loop detection across process restarts (port of the s_lua_boot_crashes part of
 * main/clu_crash.c). A vCLU process that ends uncleanly within LUA_BOOT_LOOP_WINDOW_S of its start
 * (crash, out of memory, killed by a watchdog, then restarted by Docker / systemd) counts as an
 * early crash; after LUA_BOOT_LOOP_CRASHES of them in a row MAIN.LUA is not run (emergency mode),
 * so OM can upload a fixed project.
 *
 * deviation: the firmware counts only crashes the Lua task was involved in; a host process cannot
 * tell, so every unclean early end counts. Crashes inside the VM (os.exit(), a trap) are counted
 * by the Lua worker itself (LuaRuntime.worker.ts).
 *
 * State runtime/state/lua-boot.json: `running` while a start has not settled yet.
 */
import type { TaggedLogger } from '../log/Logger.js';
import type { StateStore } from '../config/StateStore.js';

/** Firmware LUA_BOOT_LOOP_WINDOW_S. */
export const LUA_BOOT_LOOP_WINDOW_SECONDS = 120;
/** Firmware LUA_BOOT_LOOP_CRASHES. */
const LUA_BOOT_LOOP_CRASHES = 2;
const LUA_BOOT_STATE_NAME = 'lua-boot';

interface LuaBootState {
  running: boolean;
  earlyCrashes: number;
}

export class LuaBootLoop {
  constructor(private readonly _stateStore: StateStore, private readonly _log: TaggedLogger) {}

  /**
   * At start (firmware clu_crash_init): a previous start that never settled was an early crash.
   * @returns true when MAIN.LUA must not run (firmware clu_crash_lua_boot_loop).
   */
  begin(): boolean {
    const previous = this._stateStore.read(LUA_BOOT_STATE_NAME, (error) => {
      this._log.error(`${LUA_BOOT_STATE_NAME} state unreadable, ignored: ${error.message}`);
    }) as Partial<LuaBootState> | undefined;
    const previousCrashes = typeof previous?.earlyCrashes === 'number' ? previous.earlyCrashes : 0;
    const earlyCrashes = previous?.running === true ? Math.min(previousCrashes + 1, LUA_BOOT_LOOP_CRASHES) : 0;
    if (earlyCrashes > 0) {
      this._log.error(`the previous run ended uncleanly within ${LUA_BOOT_LOOP_WINDOW_SECONDS} s (${earlyCrashes} in a row)`);
    }
    this._write({ running: true, earlyCrashes });
    return earlyCrashes >= LUA_BOOT_LOOP_CRASHES;
  }

  /** After LUA_BOOT_LOOP_WINDOW_SECONDS or at a clean shutdown: this start ends the streak. */
  settle(): void {
    this._write({ running: false, earlyCrashes: 0 });
  }

  private _write(state: LuaBootState): void {
    try {
      this._stateStore.write(LUA_BOOT_STATE_NAME, state);
    } catch (error) {
      this._log.error(`cannot store ${LUA_BOOT_STATE_NAME}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
