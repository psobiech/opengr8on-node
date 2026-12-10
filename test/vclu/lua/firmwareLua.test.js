// The firmware's own Lua host tests (external/clu-esp32/test/host/test_*.lua) run unchanged
// inside the wasm VM (TODO.md 3.4). Each `ok` / `FAIL` line they print becomes one node test.
// They bring their own __clu stub, so this is a plain VM (full standard libraries, no prelude
// loaded by us): components/ is mounted read-only in spirit, test/host/ is a temp copy because
// test_prelude.lua writes fixtures/binmod.lua.
// Skipped when the submodule is not checked out; needs `npm run build:vclu` (engine in dist).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  FIRMWARE_TEST_DIRECTORY, PRELUDE_EXPECTED_FAILURES, runFirmwareLuaScript,
} from '../helpers/firmwareLuaRunner.js';

const SUBMODULE_SKIP = !existsSync(FIRMWARE_TEST_DIRECTORY) && 'external/clu-esp32 submodule not checked out';
const FIRMWARE_LUA_TESTS = ['test_prelude.lua', 'test_mqtt.lua', 'test_http.lua', 'test_mysensors.lua'];

/**
 * Checks that fail by design in this VM, by script and check name. The firmware runs these
 * scripts with the host's double-precision lua5.3; the VM is the device's float build.
 */
const EXPECTED_FAILURES = { 'test_prelude.lua': PRELUDE_EXPECTED_FAILURES };

const scriptResults = {};
if (!SUBMODULE_SKIP) {
  for (const scriptName of FIRMWARE_LUA_TESTS) scriptResults[scriptName] = await runFirmwareLuaScript(scriptName);
}

describe('firmware Lua host tests in the wasm VM', { skip: SUBMODULE_SKIP }, () => {
  for (const scriptName of FIRMWARE_LUA_TESTS) {
    describe(scriptName, () => {
      const result = scriptResults[scriptName];
      const expectedFailures = EXPECTED_FAILURES[scriptName] ?? {};

      it('runs to the end', () => {
        assert.equal(result.error, undefined, `${result.error}\n${result.otherLines.join('\n')}`);
        assert.ok(result.checks.length > 0, 'no ok / FAIL lines');
        const failedCheckCount = result.checks.filter((check) => !check.passed).length;
        assert.equal(result.exitStatus, failedCheckCount === 0 ? 0 : 1, 'os.exit status');
      });

      for (const [checkIndex, check] of result.checks.entries()) {
        const expectedFailureReason = expectedFailures[check.name];
        if (expectedFailureReason !== undefined) {
          // Asserted as a failure rather than marked todo: node's spec reporter lists failed todo
          // tests under "failing tests", and a check that starts passing must leave the list.
          it(`${checkIndex + 1}. ${check.name} fails as expected (${expectedFailureReason})`, () => {
            assert.ok(!check.passed, 'passes now: remove it from EXPECTED_FAILURES');
          });
          continue;
        }
        it(`${checkIndex + 1}. ${check.name}`, () => {
          assert.ok(check.passed, `FAIL ${check.name}\n${result.otherLines.join('\n')}`);
        });
      }

      for (const checkName of Object.keys(expectedFailures)) {
        it(`expected failure "${checkName}" still exists`, () => {
          assert.ok(result.checks.some((check) => check.name === checkName), 'renamed or removed: update EXPECTED_FAILURES');
        });
      }
    });
  }
});
