// LuaHost + LuaRuntime.worker (TODO.md D2, 2.3): the Lua VM alone in a worker, req: calls as
// messages drained by SYSTEM.Loop, reload / halt by unwinding, the firmware boot sequence
// (components/clu_lua/clu_lua.c run_vm). Needs `npm run build:vclu`: after a plain `npm run build`
// the worker finds no firmware Lua and start() fails saying so.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LuaHost, LuaCallTimeoutError } from '../../../dist/vclu/runtime/LuaHost.js';
import { VirtualClock } from '../../../dist/vclu/clock/VirtualClock.js';
import { Logger, LogLevel } from '../../../dist/vclu/log/Logger.js';

const SERIAL_NUMBER = 0x0abc1234;
const CALL_TIMEOUT_MS = 3000;
const CLU_STATE_OK = 1;
const CLU_STATE_EMERGENCY = 4;
const MAIN_LOOP = 'SYSTEM.Init()\nrepeat SYSTEM.Loop() until false\n';
const CLOSE_HOOK = `
__hooks.close[#__hooks.close + 1] = function()
  local file = assert(io.open("/a/closed.txt", "w"))
  file:write("closed")
  file:close()
end
`;

describe('LuaHost / LuaRuntime.worker', { timeout: 60_000 }, () => {
  describe('MAIN.LUA running SYSTEM.Loop', () => {
    let testHost;
    before(async () => {
      testHost = await startTestHost({
        'MAIN.LUA': `
          ticks = 0
          TIM = OBJECT:new(6, "TIM")
          TIM:set(0, 20) -- Time [ms]
          TIM:set(1, 1)  -- Mode: interval
          TIM:add_event(0, function() ticks = ticks + 1 end)
          CLU = OBJECT:new(0, 0x7F000001, "CLU")
          CLU:add_event(0, function() initFired = true end)
          print("printed", print, nil)
          SYSTEM.Init()
          TIM:execute(0)
          ${MAIN_LOOP}`,
      });
    });
    after(() => testHost.close());

    it('ticks a Timer object while MAIN.LUA loops (the worker is not starved)', async () => {
      await waitFor(async () => Number(await testHost.call('ticks')) >= 5, 'Timer ticks');
    });

    it('answers req: calls nested in SYSTEM.Loop, with __req_from set', async () => {
      assert.equal(await testHost.call('1 + 1'), '2');
      assert.equal(await testHost.host.call('__req_from', '10.1.2.3', CALL_TIMEOUT_MS), '10.1.2.3');
    });

    it('fires OnInit and reports state OK after SYSTEM.Init', async () => {
      assert.equal(await testHost.call('initFired'), 'true');
      assert.equal(await testHost.call('CLU:get(2)'), String(CLU_STATE_OK));
      assert.equal(testHost.host.cluState, CLU_STATE_OK);
    });

    it('logs print() through the host, any value formatted with tostring', () => {
      const printed = testHost.logLines.find((line) => line.tag === 'lua_script' && line.text.startsWith('printed\t'));
      assert.ok(printed, 'no print() line');
      assert.match(printed.text, /^printed\tfunction: .+\tnil$/);
    });

    it('sends clientReport bodies to the host', async () => {
      await testHost.call('SYSTEM:clientRegister("127.0.0.1", 5555, 9, {{CLU, 0}})');
      await waitFor(() => testHost.reports.length > 0, 'clientReport');
      assert.deepEqual(testHost.reports[0].slice(0, 2), ['127.0.0.1', 5555]);
      assert.match(testHost.reports[0][2], /^clientReport:9:\{\d+\}$/);
    });
  });

  describe('SetDateTime (virtual clock)', () => {
    const DAY_MILLISECONDS = 24 * 3600 * 1000;

    it('starts from the clock offset main passes in', async () => {
      const testHost = await startTestHost({}, { clock: new VirtualClock(-DAY_MILLISECONDS) });
      try {
        const luaSeconds = Number(await testHost.call('os.time()'));
        assert.ok(Math.abs(luaSeconds - (Date.now() - DAY_MILLISECONDS) / 1000) < 5, `os.time() = ${luaSeconds}`);
      } finally {
        await testHost.close();
      }
    });

    it('moves os.time(), not the host clock; main gets the offset; OnTimeChange fires', async () => {
      const testHost = await startTestHost({
        'MAIN.LUA': `
          timeChanges = 0
          CLU = OBJECT:new(0, 0x7F000001, "CLU")
          CLU:add_event(13, function() timeChanges = timeChanges + 1 end)
          ${MAIN_LOOP}`,
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 1100)); // prelude time_check: once a second
        const targetSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
        await testHost.call(`CLU:execute(2, ${targetSeconds})`);
        const luaSeconds = Number(await testHost.call('os.time()'));
        assert.ok(luaSeconds - targetSeconds >= 0 && luaSeconds - targetSeconds < 5, `os.time() = ${luaSeconds}`);
        assert.ok(Math.abs(Date.now() / 1000 - targetSeconds) > 6 * 24 * 3600, 'host clock moved');
        await waitFor(() => testHost.clockSets.length === 1, 'onClockSet');
        assert.equal(testHost.host.clock.offsetMilliseconds, testHost.clockSets[0]);
        assert.ok(Math.abs(testHost.host.clock.wallSeconds() - targetSeconds) < 5);
        await waitFor(async () => (await testHost.call('timeChanges')) === '1', 'OnTimeChange');
      } finally {
        await testHost.close();
      }
    });
  });

  describe('reload, halt and os.exit()', () => {
    it('reload runs the close hooks and boots a fresh VM', async () => {
      const testHost = await startTestHost({ 'MAIN.LUA': `${CLOSE_HOOK}${MAIN_LOOP}` });
      try {
        await testHost.call('leftover = 1');
        testHost.host.reload();
        await waitFor(() => existsSync(join(testHost.aDriveDirectory, 'closed.txt')), 'close hook');
        assert.equal(await testHost.call('leftover'), 'nil');
      } finally {
        await testHost.close();
      }
    });

    it('halt stops a script that never calls SYSTEM.Loop and runs the close hooks', async () => {
      const testHost = await startTestHost({ 'MAIN.LUA': `${CLOSE_HOOK}while true do end\n` });
      try {
        await assert.rejects(testHost.host.call('1', '127.0.0.1', 200), LuaCallTimeoutError);
        await testHost.host.halt();
        assert.equal(readFileSync(join(testHost.aDriveDirectory, 'closed.txt'), 'utf8'), 'closed');
        await assert.rejects(testHost.call('1'), /not running/);
      } finally {
        await testHost.close();
      }
    });

    it('os.exit() answers "nil" and the VM restarts (firmware: reboot)', async () => {
      const testHost = await startTestHost({ 'MAIN.LUA': MAIN_LOOP });
      try {
        await testHost.call('leftover = 1');
        assert.equal(await testHost.call('os.exit()'), 'nil');
        await waitFor(async () => (await testHost.call('1 + 1')) === '2', 'restarted VM');
        assert.equal(await testHost.call('leftover'), 'nil');
        assert.ok(testHost.logLines.some((line) => line.text.includes('os.exit')), 'restart not logged');
        assert.equal(process.exitCode, undefined);
      } finally {
        await testHost.close();
      }
    });

    it('MAIN.LUA ending the VM on two boots in a row is not run again: BAD_M.LUA, emergency', async () => {
      const testHost = await startTestHost({ 'MAIN.LUA': `os.exit(3)\n${MAIN_LOOP}` });
      try {
        await waitFor(() => testHost.host.cluState === CLU_STATE_EMERGENCY, 'emergency state');
        assert.equal(await testHost.call('checkAlive()'), 'emergency');
        assert.ok(existsSync(join(testHost.aDriveDirectory, 'BAD_M.LUA')));
      } finally {
        await testHost.close();
      }
    });
  });

  describe('boot without MAIN.LUA', () => {
    it('idles in state OK with the default checkAlive() (serial in hex)', async () => {
      const testHost = await startTestHost({});
      try {
        assert.equal(await testHost.call('checkAlive()'), '0abc1234');
        assert.equal(testHost.host.cluState, CLU_STATE_OK);
      } finally {
        await testHost.close();
      }
    });
  });

  describe('local CLU features and the time zone (feature 23)', () => {
    const CLU_MAIN_LUA = `CLU = OBJECT:new(0, 0x7F000001, "CLU")\n${MAIN_LOOP}`;

    it('starts in the given zone; set(23, n) moves os.date and the date features, and tells the host', async () => {
      const cluFeatures = [];
      const testHost = await startTestHost({ 'MAIN.LUA': CLU_MAIN_LUA }, {
        timeZoneIndex: 22, // UTC
        onCluFeature: (...cluFeature) => cluFeatures.push(cluFeature),
      });
      try {
        assert.equal(await testHost.call('os.date("%Z")'), 'UTC');
        await testHost.call('CLU:set(23, 15)'); // EST5EDT
        assert.match(await testHost.call('os.date("%Z")'), /^E[SD]T$/);
        assert.deepEqual(cluFeatures, [[23, null, 15]]);
        assert.equal(await testHost.call('CLU:get(5) == os.date("%Y-%m-%d")'), 'true');
        assert.equal(await testHost.call('CLU:get(11) == os.date("*t").hour and CLU:get(9) == os.date("*t").year'), 'true');
        assert.equal(await testHost.call('CLU:get(10) == (os.date("*t").wday + 5) % 7 + 1'), 'true');
        assert.equal(await testHost.call('CLU:get(23)'), '15', 'stored by the prelude');

        await testHost.call('CLU:set(23, "x")'); // not a number: 0, Europe/Warsaw
        assert.match(await testHost.call('os.date("%Z")'), /^CES?T$/);
        await testHost.call('CLU:set(22, "pool.ntp.org")');
        assert.deepEqual(cluFeatures.slice(1), [[23, 'x', 0], [22, 'pool.ntp.org', 0]]);
      } finally {
        await testHost.close();
      }
    });
  });

  describe('remote CLU calls', () => {
    const REMOTE_MAIN_LUA = `PEER = OBJECT:new(1, "192.168.1.21", "PEER")\n${MAIN_LOOP}`;
    const MAX_REMOTE_CALLS_IN_FLIGHT = 17;

    it('hands the call to onRemoteCall and resumes the waiting Lua thread with the result', async () => {
      const remoteCalls = [];
      const testHost = await startTestHost({ 'MAIN.LUA': REMOTE_MAIN_LUA }, {
        onRemoteCall: (...remoteCall) => remoteCalls.push(remoteCall),
      });
      try {
        await testHost.call('__spawn("test", function() RESULT = PEER:execute(0, "DOU1:get(0)") end)');
        assert.equal(remoteCalls.length, 1);
        const [remoteCallId, ipAddress, script] = remoteCalls[0];
        assert.equal(ipAddress, '192.168.1.21');
        assert.equal(script, 'DOU1:get(0)');
        testHost.host.postRemoteResult(remoteCallId, '17');
        await waitFor(async () => (await testHost.call('RESULT')) === '17', 'the remote result in Lua');
      } finally {
        await testHost.close();
      }
    });

    it('without onRemoteCall a call ends as "error"', async () => {
      const testHost = await startTestHost({ 'MAIN.LUA': REMOTE_MAIN_LUA });
      try {
        await testHost.call('__spawn("test", function() RESULT = PEER:execute(0, "x()") end)');
        await waitFor(async () => (await testHost.call('RESULT')) === 'error', 'the "error" result');
      } finally {
        await testHost.close();
      }
    });

    it(`sends at most ${MAX_REMOTE_CALLS_IN_FLIGHT} calls not answered yet; an answer frees a slot`, async () => {
      const remoteCalls = [];
      const testHost = await startTestHost({ 'MAIN.LUA': REMOTE_MAIN_LUA }, {
        onRemoteCall: (...remoteCall) => remoteCalls.push(remoteCall),
      });
      try {
        await testHost.call('for i = 1, 20 do PEER:set(0, i) end');
        assert.equal(remoteCalls.length, MAX_REMOTE_CALLS_IN_FLIGHT);
        assert.ok(testHost.logLines.some((entry) => entry.text.startsWith('remote queue full')));
        const remoteCallIds = remoteCalls.map(([remoteCallId]) => remoteCallId);
        assert.deepEqual(remoteCallIds, remoteCallIds.map((_, index) => remoteCallIds[0] + index), 'increasing ids');

        testHost.host.postRemoteResult(remoteCallIds[0], null);
        await waitFor(async () => {
          await testHost.call('PEER:set(0, 99)');
          return remoteCalls.length > MAX_REMOTE_CALLS_IN_FLIGHT;
        }, 'a call sent after an answer');
      } finally {
        await testHost.close();
      }
    });
  });
});

async function startTestHost(aDriveFiles, hostOptions = {}) {
  const aDriveDirectory = mkdtempSync(join(tmpdir(), 'luahost-a-'));
  for (const [fileName, content] of Object.entries(aDriveFiles)) {
    writeFileSync(join(aDriveDirectory, fileName), content);
  }
  const reports = [];
  const logLines = [];
  const clockSets = [];
  const host = new LuaHost({
    aDriveDirectory,
    serialNumber: SERIAL_NUMBER,
    onReport: (address, port, body) => reports.push([address, port, body]),
    logger: new Logger({ level: LogLevel.debug, sinks: [(entry) => logLines.push(entry)] }),
    onClockSet: (offsetMilliseconds) => clockSets.push(offsetMilliseconds),
    ...hostOptions,
  });
  try {
    await host.start();
  } catch (error) {
    rmSync(aDriveDirectory, { recursive: true, force: true });
    throw error;
  }
  return {
    host,
    aDriveDirectory,
    reports,
    logLines,
    clockSets,
    call: (expression) => host.call(expression, '127.0.0.1', CALL_TIMEOUT_MS),
    async close() {
      await host.halt();
      rmSync(aDriveDirectory, { recursive: true, force: true });
    },
  };
}

async function waitFor(condition, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
