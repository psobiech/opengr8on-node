/**
 * Class 0, the local CLU (clu_ZWAVE_2_ft00000003_fv203 interface): port of clu0_get / clu0_set /
 * clu0_execute in components/clu_lua/clu_lua.c. The GATE variant (gate0_get) comes with the GATE
 * identities (D4, M5).
 *
 * Date 5, Time 6 and Day … Minute 7–12 need the CLU zone, which only the VM knows: the Lua part of
 * the binding (CluBinding.ts) answers them from os.date before this class is asked.
 */
import type { CluRuntime, ClassHooks } from './CluBinding.js';
import type { LuaEncodable, LuaObjectDescriptor, LuaValue } from './lua-wasm/LuaValueCodec.js';
import { LuaTable } from './lua-wasm/LuaValueCodec.js';
import { LogLevel } from './LuaBridgeMessages.js';

const USE_CLOUD_FEATURE = 18;
const TIME_ZONE_FEATURE = 23;
const INT32_MAX = 0x7fffffff;
const INT32_MIN = -0x80000000;
/** Interface default of UseCloud. */
const USE_CLOUD_DEFAULT = 1;

export class LocalCluClass implements ClassHooks {
  /** Settable features are stored by the prelude in _f; the ones get() reads back are mirrored here. */
  private readonly _storedFeatures = new Map<number, LuaValue>();

  constructor(private readonly _runtime: CluRuntime) {}

  get(_object: LuaObjectDescriptor, featureIndex: number): [boolean, LuaEncodable?] {
    switch (featureIndex) {
      case 0: return [true, this._runtime.uptimeSeconds()]; // Uptime
      case 2: return [true, this._runtime.cluState]; // State
      case 3: return [true, 1]; // IsLocalPower
      case 13: return [true, Math.floor(this._runtime.wallSeconds())];
      case 17: return [true, this._runtime.settings.firmwareVersion];
      case USE_CLOUD_FEATURE: return [true, this._storedFeatures.get(USE_CLOUD_FEATURE) ?? USE_CLOUD_DEFAULT];
      case 19: return [true, 0]; // CloudConnection: no MQTT client yet (TODO.md 3.9)
      case 35: return [true, '']; // LastMeasurementSendTime: no measurements sent
      default: return [false];
    }
  }

  /**
   * Never handled: the prelude stores the value in _f. The host hears of every set (firmware
   * clu0_set → cfg.clu_feature); the time zone applies here, in the VM.
   */
  set(_object: LuaObjectDescriptor, featureIndex: number, value: LuaValue): boolean {
    if (featureIndex === USE_CLOUD_FEATURE) this._storedFeatures.set(featureIndex, value);
    const numericValue = featureNumber(value);
    if (featureIndex === TIME_ZONE_FEATURE) this._runtime.setTimeZone(numericValue);
    this._runtime.post({
      type: 'cluFeature',
      featureIndex,
      stringValue: typeof value === 'string' ? value : null,
      numericValue,
    });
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

/**
 * Firmware feature_num: an integer saturated to int32, a float truncated (NaN → INT32_MIN), a
 * numeric string converted, anything else 0.
 */
function featureNumber(value: LuaValue): number {
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') return 0;
  const number = toNumber(value);
  if (Number.isNaN(number)) return typeof value === 'string' ? 0 : INT32_MIN;
  return Math.max(INT32_MIN, Math.min(INT32_MAX, Math.trunc(number)));
}

/** luaL_tolstring for the values the codec carries (a table has no address on this side). */
function luaToString(value: LuaValue | undefined): string {
  if (value === undefined) return '';
  if (value === null) return 'nil';
  if (value instanceof LuaTable || typeof value === 'object') return 'table';
  return String(value);
}
