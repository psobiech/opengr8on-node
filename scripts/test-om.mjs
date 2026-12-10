#!/usr/bin/env node
/**
 * npm run test:om -- <OM.LUA>: the firmware's test_prelude.lua with a real OM.LUA in the wasm VM
 * (firmware `make test-lua OM=<path>`): the project's objects must load and SYSTEM.Init / Loop
 * must run. Prints every check; exit code 1 on an unexpected failure. Needs `npm run build:vclu`
 * and the external/clu-esp32 submodule.
 */
import { existsSync } from 'node:fs';
import {
  FIRMWARE_TEST_DIRECTORY, PRELUDE_EXPECTED_FAILURES, runFirmwareLuaScript,
} from '../test/vclu/helpers/firmwareLuaRunner.js';

const omLuaPath = process.argv[2];
if (omLuaPath === undefined || !existsSync(omLuaPath)) {
  process.stderr.write('usage: npm run test:om -- <path to OM.LUA>\n');
  process.exit(2);
}
if (!existsSync(FIRMWARE_TEST_DIRECTORY)) {
  process.stderr.write('external/clu-esp32 submodule not checked out\n');
  process.exit(2);
}

const result = await runFirmwareLuaScript('test_prelude.lua', omLuaPath);
for (const line of result.otherLines) console.log(line);
let unexpectedFailureCount = 0;
for (const check of result.checks) {
  const expectedFailureReason = PRELUDE_EXPECTED_FAILURES[check.name];
  if (!check.passed && expectedFailureReason === undefined) unexpectedFailureCount++;
  const note = !check.passed && expectedFailureReason !== undefined ? ` (expected: ${expectedFailureReason})` : '';
  console.log(`${check.passed ? 'ok  ' : 'FAIL'} ${check.name}${note}`);
}
if (result.error !== undefined) console.log(`error: ${result.error}`);
console.log(`${result.checks.length} checks, ${unexpectedFailureCount} unexpected failures`);
process.exit(result.error === undefined && unexpectedFailureCount === 0 ? 0 : 1);
