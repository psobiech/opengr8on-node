// LuaBootLoop (TODO.md 3.3): MAIN.LUA boot loops across process restarts, as s_lua_boot_crashes in
// the firmware's clu_crash.c.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LuaBootLoop } from '../../../dist/vclu/diag/LuaBootLoop.js';
import { StateStore } from '../../../dist/vclu/config/StateStore.js';
import { Logger } from '../../../dist/vclu/log/Logger.js';
import { startTestServer } from '../helpers/testServer.js';

describe('LuaBootLoop', () => {
  let stateDirectory;
  beforeEach(() => {
    stateDirectory = mkdtempSync(join(tmpdir(), 'vclu-luaboot-'));
  });
  afterEach(() => rmSync(stateDirectory, { recursive: true, force: true }));

  it('two unclean early ends in a row skip MAIN.LUA; a settled start ends the streak', () => {
    assert.equal(createBootLoop().begin(), false, 'first start');
    assert.equal(createBootLoop().begin(), false, 'one early crash');
    assert.equal(createBootLoop().begin(), true, 'two early crashes');
    assert.equal(createBootLoop().begin(), true, 'still skipped while it keeps crashing');
    const settledBootLoop = createBootLoop();
    settledBootLoop.settle();
    assert.equal(createBootLoop().begin(), false, 'after a settled start');
  });

  it('marks the start as running until settled', () => {
    const bootLoop = createBootLoop();
    bootLoop.begin();
    assert.deepEqual(readState(), { running: true, earlyCrashes: 0 });
    bootLoop.settle();
    assert.deepEqual(readState(), { running: false, earlyCrashes: 0 });
  });

  function createBootLoop() {
    return new LuaBootLoop(new StateStore(stateDirectory), new Logger({ sinks: [] }).tagged('server'));
  }

  function readState() {
    return JSON.parse(readFileSync(join(stateDirectory, 'lua-boot.json'), 'utf8'));
  }
});

describe('Server after a boot loop', { timeout: 60_000 }, () => {
  it('skips MAIN.LUA (kept as BAD_M.LUA, emergency); a clean shutdown ends the streak', async () => {
    const testServer = await startTestServer(
      { 'MAIN.LUA': 'function checkAlive() return "main" end\nSYSTEM.Init()\nrepeat SYSTEM.Loop() until false\n' },
      { stateFiles: { 'lua-boot': { running: true, earlyCrashes: 1 } } },
    );
    const { aDriveDirectory, stateDirectory } = testServer;
    try {
      assert.equal(await testServer.execute('checkAlive()'), 'emergency');
      assert.equal(existsSync(join(aDriveDirectory, 'BAD_M.LUA')), true);
    } finally {
      await testServer.server.close();
      const luaBootState = JSON.parse(readFileSync(join(stateDirectory, 'lua-boot.json'), 'utf8'));
      assert.deepEqual(luaBootState, { running: false, earlyCrashes: 0 });
      await testServer.close();
    }
  });
});
