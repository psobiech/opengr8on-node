// Characterisation tests (TODO.md 2.1), now on the D2 structure (LuaHost / LuaRuntime.worker): how
// `Server` boots Lua from a:\ — the OM-generated MAIN.LUA with the firmware's OM.LUA / USER.LUA
// fixtures (copied from external/clu-esp32/test/host/fixtures at df3de07), and the emergency
// fallback when MAIN.LUA fails, as components/clu_lua/clu_lua.c run_vm does.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, SERIAL_NUMBER_HEX } from './helpers/testServer.js';

const FIXTURE_DIRECTORY = fileURLToPath(new URL('./fixtures/lua/', import.meta.url));
const STARTUP_TIMEOUT = { timeout: 60_000 };
const STATE_FEATURE = 2;
const CLU_STATE_OK = 1;
const CLU_STATE_EMERGENCY = 4;
const FAILING_MAIN_LUA = 'error("MAIN.LUA failed on purpose")\n';

describe('Lua boot from a:\\ (characterisation)', { timeout: 120_000 }, () => {
  describe('MAIN.LUA with the OM.LUA / USER.LUA fixtures', () => {
    let testServer;

    before(async () => {
      testServer = await startTestServer(readFixtures('MAIN.LUA', 'OM.LUA', 'USER.LUA', 'EMERGNCY.LUA'));
    }, STARTUP_TIMEOUT);

    after(() => testServer?.close());

    it('answers checkAlive() from MAIN.LUA', async () => {
      assert.equal(await testServer.execute('checkAlive()'), SERIAL_NUMBER_HEX);
    });

    it('loaded USER.LUA (require "user" finds the upper-case file, as on FAT)', async () => {
      assert.equal(await testServer.execute('userFn()'), 'user-ok');
    });

    it('loaded OM.LUA (require "om"): globals and the local CLU object', async () => {
      assert.equal(await testServer.execute('getVar("keep")'), 'init');
      assert.equal(await testServer.execute('_type["restored"]'), 'number');
      assert.match(await testServer.execute('CLU100000001:get(0)'), /^\d+$/, 'Uptime');
    });

    it('runs OnInit (CLU event 0) after SYSTEM.Init', async () => {
      assert.equal(await testServer.execute('initDone'), 'true');
    });

    it('reports state OK after SYSTEM.Init', async () => {
      assert.equal(await testServer.execute(`CLU100000001:get(${STATE_FEATURE})`), String(CLU_STATE_OK));
      assert.equal(testServer.server.luaHost.cluState, CLU_STATE_OK);
    });
  });

  describe('MAIN.LUA throws, EMERGNCY.LUA present', () => {
    let testServer;

    before(async () => {
      testServer = await startTestServer({ ...readFixtures('EMERGNCY.LUA'), 'MAIN.LUA': FAILING_MAIN_LUA });
    }, STARTUP_TIMEOUT);

    after(() => testServer?.close());

    it('runs EMERGNCY.LUA: checkAlive() answers "emergency"', async () => {
      assert.equal(await testServer.execute('checkAlive()'), 'emergency');
    });

    it('still runs other scripts in the emergency VM', async () => {
      assert.equal(await testServer.execute('1 + 1'), '2');
    });

    it('keeps the failed MAIN.LUA as BAD_M.LUA', () => {
      assert.equal(existsSync(join(testServer.aDriveDirectory, 'MAIN.LUA')), false);
      assert.equal(readFileSync(join(testServer.aDriveDirectory, 'BAD_M.LUA'), 'utf8'), FAILING_MAIN_LUA);
    });

    it('has the local CLU in state EMERGENCY(4)', () => {
      assert.equal(testServer.server.luaHost.cluState, CLU_STATE_EMERGENCY);
    });
  });

  describe('MAIN.LUA throws, EMERGNCY.LUA missing', () => {
    let testServer;

    before(async () => {
      testServer = await startTestServer({ 'MAIN.LUA': FAILING_MAIN_LUA });
    }, STARTUP_TIMEOUT);

    after(() => testServer?.close());

    it('answers checkAlive() with "emergency", the firmware default, from a running VM', async () => {
      assert.equal(await testServer.execute('checkAlive()'), 'emergency');
      assert.equal(await testServer.execute('1 + 1'), '2');
    });

    it('has the local CLU in state EMERGENCY(4)', () => {
      assert.equal(testServer.server.luaHost.cluState, CLU_STATE_EMERGENCY);
    });
  });
});

function readFixtures(...fileNames) {
  return Object.fromEntries(fileNames.map((fileName) => [fileName, readFileSync(join(FIXTURE_DIRECTORY, fileName))]));
}
