// build:vclu output: the firmware Lua copied from the external/clu-esp32 submodule into
// dist/vclu/lua/ (scripts/copy-vclu-lua.mjs). Skipped when the submodule is not checked out.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIRMWARE_COMPONENTS = fileURLToPath(new URL('../../external/clu-esp32/components/', import.meta.url));
const OUTPUT_DIRECTORY = fileURLToPath(new URL('../../dist/vclu/lua/', import.meta.url));
const SUBMODULE_SKIP = !existsSync(FIRMWARE_COMPONENTS) && 'external/clu-esp32 submodule not checked out';
const COPIED_FILES = {
  'prelude.lua': 'clu_lua/prelude.lua',
  'objects.lua': 'clu_lua/objects.lua',
  'http.lua': 'clu_http/http.lua',
  'mysensors.lua': 'clu_mysensors/mysensors.lua',
};

describe('build:vclu firmware Lua', { skip: SUBMODULE_SKIP }, () => {
  it('ran (dist/vclu/lua exists; use npm run build:vclu, not build)', () => {
    assert.ok(existsSync(OUTPUT_DIRECTORY), `${OUTPUT_DIRECTORY} missing`);
  });

  for (const [outputName, firmwarePath] of Object.entries(COPIED_FILES)) {
    it(`copies ${firmwarePath} unchanged`, () => {
      assert.ok(readOutput(outputName).equals(readFirmware(firmwarePath)));
    });
  }

  it('joins the MQTT parts in parts.txt order into mqtt.lua', () => {
    const partNames = readFirmware('clu_mqtt/lua/parts.txt').toString('utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(partNames.length > 0);
    const expected = Buffer.concat(partNames.map((partName) => readFirmware(`clu_mqtt/lua/${partName}`)));
    assert.ok(readOutput('mqtt.lua').equals(expected));
  });
});

function readOutput(fileName) {
  return readFileSync(OUTPUT_DIRECTORY + fileName);
}

function readFirmware(relativePath) {
  return readFileSync(FIRMWARE_COMPONENTS + relativePath);
}
