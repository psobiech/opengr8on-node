// Runs one of the firmware's Lua host tests (external/clu-esp32/test/host/test_*.lua) in the wasm
// VM: components/ mounted as /fw/components, a temp copy of test/host/ as /fw/test/host (test_prelude.lua
// writes fixtures/binmod.lua), optionally a real OM.LUA as /om/<name> passed as arg[1]
// (firmware `make test-lua OM=<path>`). Used by test/vclu/lua/firmwareLua.test.js and
// scripts/test-om.mjs. Needs `npm run build:vclu` (engine in dist).
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIRMWARE_DIRECTORY = fileURLToPath(new URL('../../../external/clu-esp32/', import.meta.url));
export const FIRMWARE_TEST_DIRECTORY = join(FIRMWARE_DIRECTORY, 'test/host');
/**
 * test_prelude.lua checks that fail by design in this VM: the firmware runs it with the host's
 * double-precision lua5.3, the VM is the device's float build.
 */
export const PRELUDE_EXPECTED_FAILURES = Object.freeze({
  // %.17g of the float 0.1 is 0.10000000149011612 (the device writes the same into STORAGE.DAT).
  'ser int/float/str': 'float build: __ser(0.1) differs from the double-precision host Lua',
});
const VIRTUAL_FIRMWARE_DIRECTORY = '/fw';
const VIRTUAL_TEST_DIRECTORY = `${VIRTUAL_FIRMWARE_DIRECTORY}/test/host`;
const VIRTUAL_OM_DIRECTORY = '/om';
const TEST_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * @param {string} scriptName e.g. "test_prelude.lua"
 * @param {string} [omLuaPath] host path of an OM.LUA for test_prelude.lua's arg[1]
 * @returns {{ checks: { passed: boolean, name: string }[], otherLines: string[], exitStatus?: number, error?: string }}
 */
export async function runFirmwareLuaScript(scriptName, omLuaPath) {
  const { LuaVm } = await import('../../../dist/vclu/runtime/lua-wasm/LuaVm.js');
  const testDirectoryCopy = mkdtempSync(join(tmpdir(), 'vclu-firmware-lua-'));
  cpSync(FIRMWARE_TEST_DIRECTORY, testDirectoryCopy, { recursive: true });
  const printedLines = [];
  const mounts = [
    { virtualPath: `${VIRTUAL_FIRMWARE_DIRECTORY}/components`, hostDirectory: join(FIRMWARE_DIRECTORY, 'components') },
    { virtualPath: VIRTUAL_TEST_DIRECTORY, hostDirectory: testDirectoryCopy },
  ];
  if (omLuaPath !== undefined) mounts.push({ virtualPath: VIRTUAL_OM_DIRECTORY, hostDirectory: dirname(resolve(omLuaPath)) });
  const vm = await LuaVm.create({
    memoryLimitBytes: TEST_MEMORY_LIMIT_BYTES,
    host: {
      monotonicMilliseconds: () => performance.now(),
      wallSeconds: () => Date.now() / 1000,
      isUnwindRequested: () => false,
    },
    mounts,
    print: (text) => printedLines.push(text),
    printErr: (text) => printedLines.push(text),
  });
  const result = { checks: [], otherLines: [], exitStatus: undefined, error: undefined };
  try {
    const omArgument = omLuaPath === undefined ? '' : `, [1] = ${JSON.stringify(`${VIRTUAL_OM_DIRECTORY}/${basename(omLuaPath)}`)}`;
    vm.runChunk(`arg = { [0] = "${VIRTUAL_TEST_DIRECTORY}/${scriptName}"${omArgument} }`, '=arg');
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
