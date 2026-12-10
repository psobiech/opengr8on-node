// TimeZones (TODO.md 3.5): the CLU TimeZone table is the firmware's TZ[] (main/clu_time.c), and
// every rule is one the VM's clu_tz.c evaluates.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeTimeZoneIndex, TIME_ZONE_RULES } from '../../../dist/vclu/clock/TimeZones.js';
import { LuaVm } from '../../../dist/vclu/runtime/lua-wasm/LuaVm.js';

const FIRMWARE_TIME_SOURCE = fileURLToPath(new URL('../../../external/clu-esp32/main/clu_time.c', import.meta.url));
const SUBMODULE_SKIP = !existsSync(FIRMWARE_TIME_SOURCE) && 'external/clu-esp32 submodule not checked out';

describe('TimeZones', () => {
  it('matches the firmware TZ[] index for index', { skip: SUBMODULE_SKIP }, () => {
    const source = readFileSync(FIRMWARE_TIME_SOURCE, 'utf8');
    const tableSource = source.slice(source.indexOf('static const char *const TZ[] = {'), source.indexOf('};', source.indexOf('TZ[]')));
    const firmwareRules = [...tableSource.matchAll(/^\s*"([^"]+)",/gm)].map((match) => match[1]);
    assert.deepEqual(TIME_ZONE_RULES, firmwareRules);
  });

  it('every rule is accepted by the VM', async () => {
    const vm = await LuaVm.create({
      memoryLimitBytes: 1024 * 1024,
      host: { monotonicMilliseconds: () => performance.now(), wallSeconds: () => 0, isUnwindRequested: () => false },
      mounts: [],
      print: () => {},
      printErr: () => {},
    });
    try {
      for (const rule of TIME_ZONE_RULES) assert.doesNotThrow(() => vm.setZone(rule), rule);
    } finally {
      vm.close();
    }
  });

  it('an index out of range (or not an integer) is 0, Europe/Warsaw', () => {
    assert.equal(normalizeTimeZoneIndex(27), 27);
    for (const index of [-1, 28, 1.5, Number.NaN, -0x80000000]) assert.equal(normalizeTimeZoneIndex(index), 0);
  });
});
