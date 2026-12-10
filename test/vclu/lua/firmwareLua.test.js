// The firmware's own Lua host tests (external/clu-esp32/test/host/test_*.lua) run unchanged
// inside the wasm VM (TODO.md 3.4). Each `ok` / `FAIL` line they print becomes one node test.
// They bring their own __clu stub, so this is a plain VM (full standard libraries, no prelude
// loaded by us): components/ is mounted read-only in spirit, test/host/ is a temp copy because
// test_prelude.lua writes fixtures/binmod.lua.
// Skipped when the submodule is not checked out; needs `npm run build:vclu` (engine in dist).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIRMWARE_DIRECTORY = fileURLToPath(new URL('../../../external/clu-esp32/', import.meta.url));
const FIRMWARE_TEST_DIRECTORY = join(FIRMWARE_DIRECTORY, 'test/host');
const SUBMODULE_SKIP = !existsSync(FIRMWARE_TEST_DIRECTORY) && 'external/clu-esp32 submodule not checked out';
const VIRTUAL_FIRMWARE_DIRECTORY = '/fw';
const VIRTUAL_TEST_DIRECTORY = `${VIRTUAL_FIRMWARE_DIRECTORY}/test/host`;
const TEST_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const FIRMWARE_LUA_TESTS = ['test_prelude.lua', 'test_mqtt.lua', 'test_http.lua', 'test_mysensors.lua'];

/**
 * Checks that fail by design in this VM, by script and check name. The firmware runs these
 * scripts with the host's double-precision lua5.3; the VM is the device's float build.
 */
const EXPECTED_FAILURES = {
  'test_prelude.lua': {
    // %.17g of the float 0.1 is 0.10000000149011612 (the device writes the same into STORAGE.DAT).
    'ser int/float/str': 'float build: __ser(0.1) differs from the double-precision host Lua',
  },
};

const scriptResults = SUBMODULE_SKIP ? {} : await runFirmwareLuaTests(FIRMWARE_LUA_TESTS);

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
        it(`${checkIndex + 1}. ${check.name}`, { todo: expectedFailureReason }, () => {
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

async function runFirmwareLuaTests(scriptNames) {
  const { LuaVm } = await import('../../../dist/vclu/runtime/lua-wasm/LuaVm.js');
  const results = {};
  for (const scriptName of scriptNames) {
    results[scriptName] = await runFirmwareLuaTest(LuaVm, scriptName);
  }
  return results;
}

async function runFirmwareLuaTest(LuaVm, scriptName) {
  const testDirectoryCopy = mkdtempSync(join(tmpdir(), 'vclu-firmware-lua-'));
  cpSync(FIRMWARE_TEST_DIRECTORY, testDirectoryCopy, { recursive: true });
  const printedLines = [];
  const vm = await LuaVm.create({
    memoryLimitBytes: TEST_MEMORY_LIMIT_BYTES,
    host: {
      monotonicMilliseconds: () => performance.now(),
      wallSeconds: () => Date.now() / 1000,
      isUnwindRequested: () => false,
    },
    mounts: [
      { virtualPath: `${VIRTUAL_FIRMWARE_DIRECTORY}/components`, hostDirectory: join(FIRMWARE_DIRECTORY, 'components') },
      { virtualPath: VIRTUAL_TEST_DIRECTORY, hostDirectory: testDirectoryCopy },
    ],
    print: (text) => printedLines.push(text),
    printErr: (text) => printedLines.push(text),
  });
  const result = { checks: [], otherLines: [], exitStatus: undefined, error: undefined };
  try {
    vm.runChunk(`arg = { [0] = "${VIRTUAL_TEST_DIRECTORY}/${scriptName}" }`, '=arg');
    vm.runFile(`${VIRTUAL_TEST_DIRECTORY}/${scriptName}`);
  } catch (error) {
    if (error?.constructor?.name === 'LuaExitError') result.exitStatus = error.exitStatus;
    else result.error = error.message;
  } finally {
    vm.close();
    rmSync(testDirectoryCopy, { recursive: true, force: true });
  }
  for (const line of printedLines) {
    const checkMatch = /^(ok|FAIL) +(.*)$/.exec(line);
    if (checkMatch) result.checks.push({ passed: checkMatch[1] === 'ok', name: checkMatch[2] });
    else result.otherLines.push(line);
  }
  return result;
}
