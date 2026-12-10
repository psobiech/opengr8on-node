/**
 * Class 0, the local CLU (clu_ZWAVE_2_ft00000003_fv203 interface): port of clu0_get / clu0_set /
 * clu0_execute in components/clu_lua/clu_lua.c. The GATE variant (gate0_get) comes with the GATE
 * identities (D4, M5).
 *
 * Date / time features use UTC, the zone the VM's os.date has until TimeZone (feature 14) is
 * applied (TODO.md 3.5); then they must follow the CLU zone too.
 */
import type { CluRuntime, ClassHooks } from './CluBinding.js';
import type { LuaEncodable, LuaObjectDescriptor, LuaValue } from './lua-wasm/LuaValueCodec.js';
import { LuaTable } from './lua-wasm/LuaValueCodec.js';
import { LogLevel } from './LuaBridgeMessages.js';

const USE_CLOUD_FEATURE = 18;
/** Interface default of UseCloud. */
const USE_CLOUD_DEFAULT = 1;

export class LocalCluClass implements ClassHooks {
  /** Settable features are stored by the prelude in _f; the ones get() reads back are mirrored here. */
  private readonly _storedFeatures = new Map<number, LuaValue>();

  constructor(private readonly _runtime: CluRuntime) {}

  get(_object: LuaObjectDescriptor, featureIndex: number): [boolean, LuaEncodable?] {
    const now = new Date(this._runtime.wallSeconds() * 1000);
    switch (featureIndex) {
      case 0: return [true, this._runtime.uptimeSeconds()]; // Uptime
      case 2: return [true, this._runtime.cluState]; // State
      case 3: return [true, 1]; // IsLocalPower
      case 5: return [true, `${now.getUTCFullYear()}-${twoDigits(now.getUTCMonth() + 1)}-${twoDigits(now.getUTCDate())}`];
      case 6: return [true, `${twoDigits(now.getUTCHours())}:${twoDigits(now.getUTCMinutes())}:${twoDigits(now.getUTCSeconds())}`];
      case 7: return [true, now.getUTCDate()];
      case 8: return [true, now.getUTCMonth() + 1];
      case 9: return [true, now.getUTCFullYear()];
      case 10: return [true, now.getUTCDay() === 0 ? 7 : now.getUTCDay()]; // ISO weekday
      case 11: return [true, now.getUTCHours()];
      case 12: return [true, now.getUTCMinutes()];
      case 13: return [true, Math.floor(this._runtime.wallSeconds())];
      case 17: return [true, this._runtime.settings.firmwareVersion];
      case USE_CLOUD_FEATURE: return [true, this._storedFeatures.get(USE_CLOUD_FEATURE) ?? USE_CLOUD_DEFAULT];
      case 19: return [true, 0]; // CloudConnection: no MQTT client yet (TODO.md 3.9)
      case 35: return [true, '']; // LastMeasurementSendTime: no measurements sent
      default: return [false];
    }
  }

  /**
   * Never handled: the prelude stores the value in _f. The firmware also tells the host
   * (cfg.clu_feature: time zone, NTP, DNS, …); that message comes with its consumers (2.5, 3.5).
   */
  set(_object: LuaObjectDescriptor, featureIndex: number, value: LuaValue): boolean {
    if (featureIndex === USE_CLOUD_FEATURE) this._storedFeatures.set(featureIndex, value);
    return false;
  }

  execute(_object: LuaObjectDescriptor, methodIndex: number, methodArguments: LuaValue[]): LuaEncodable[] | undefined {
    switch (methodIndex) {
      case 0: // AddToLog(message)
        this._runtime.post({ type: 'log', level: LogLevel.info, tag: 'clu_log', text: luaToString(methodArguments[0]) });
        return [];
      case 1: // ClearLog
        return [];
      case 2: // SetDateTime(epoch): the virtual clock, never the host clock
        if (methodArguments.length > 0) {
          const epochSeconds = toNumber(methodArguments[0]);
          if (!Number.isFinite(epochSeconds)) throw new Error("bad argument #1 to 'SetDateTime' (number expected)");
          this._runtime.setWallSeconds(Math.trunc(epochSeconds));
        }
        return [];
      default:
        return undefined;
    }
  }
}

/** Lua number coercion: a number, or a string holding one; NaN for anything else. */
function toNumber(value: LuaValue | undefined): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/** luaL_tolstring for the values the codec carries (a table has no address on this side). */
function luaToString(value: LuaValue | undefined): string {
  if (value === undefined) return '';
  if (value === null) return 'nil';
  if (value instanceof LuaTable || typeof value === 'object') return 'table';
  return String(value);
}
