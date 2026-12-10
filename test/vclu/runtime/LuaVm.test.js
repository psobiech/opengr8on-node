// Lua wasm engine (TODO.md 2.4): Lua 5.3.6 built like the firmware (native/lua-wasm/build.sh),
// LuaVm.ts around it, and the value codec. Needs `npm run build:vclu` (engine files in dist).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaVm, LuaError, LuaExitError } from '../../../dist/vclu/runtime/lua-wasm/LuaVm.js';
import { aDriveMount } from '../../../dist/vclu/drives/Drives.js';
import {
  LuaTable, LuaObjectDescriptor, encodeSingleValue, decodeSingleValue, encodeValueList, decodeValueList,
} from '../../../dist/vclu/runtime/lua-wasm/LuaValueCodec.js';

const ENGINE_SOURCE_DIRECTORY = fileURLToPath(new URL('../../../src/vclu/runtime/lua-wasm/', import.meta.url));
const ENGINE_OUTPUT_DIRECTORY = fileURLToPath(new URL('../../../dist/vclu/runtime/lua-wasm/', import.meta.url));
const PRELUDE_PATH = fileURLToPath(new URL('../../../dist/vclu/lua/prelude.lua', import.meta.url));
const PRELUDE_SKIP = !existsSync(PRELUDE_PATH) && 'dist/vclu/lua/prelude.lua missing (npm run build:vclu with the submodule)';
const WARSAW_RULE = 'CET-1CEST,M3.5.0,M10.5.0/3';
const SYDNEY_RULE = 'AEST-10AEDT,M10.1.0,M4.1.0/3';
const MEGABYTE = 1024 * 1024;

describe('LuaVm engine', () => {
  describe('build output', () => {
    it('lua53.mjs / lua53.wasm match the committed lua53.sha256', () => {
      const expectedLines = readFileSync(join(ENGINE_SOURCE_DIRECTORY, 'lua53.sha256'), 'utf8').trim().split('\n');
      for (const line of expectedLines) {
        const [expectedHash, fileName] = line.split(/\s+/);
        const actualHash = createHash('sha256').update(readFileSync(join(ENGINE_SOURCE_DIRECTORY, fileName))).digest('hex');
        assert.equal(actualHash, expectedHash, `${fileName} differs from lua53.sha256: rebuild with native/lua-wasm/build.sh`);
      }
    });

    it('build:vclu copied the engine into dist unchanged', () => {
      for (const fileName of ['lua53.mjs', 'lua53.wasm']) {
        assert.ok(readFileSync(join(ENGINE_OUTPUT_DIRECTORY, fileName)).equals(readFileSync(join(ENGINE_SOURCE_DIRECTORY, fileName))),
          `dist ${fileName} is stale: npm run build:vclu`);
      }
    });
  });

  describe('numbers (firmware float build, 64-bit integers)', () => {
    let testVm;
    before(async () => { testVm = await createTestVm(); });
    after(() => testVm.vm.close());

    for (const [expression, expected] of [
      ['_VERSION', 'Lua 5.3'],
      ['tostring(0.1)', '0.1'],
      ['1/3', '0.3333333'],
      ['21.5', '21.5'],
      ['2^24 + 1', '1.677722e+07'], // float: 16777217 is not representable
      ['math.maxinteger', '9223372036854775807'],
      ['0x7fffffffffffffff + 1 == math.mininteger', 'true'],
      ['3 // 2', '1'],
      ['3 / 2', '1.5'],
      ['"10" + 1', '11.0'], // Lua 5.3: string arithmetic is float (5.4: 11)
      ['math.type(2^53)', 'float'],
    ]) {
      it(`${expression} → ${expected}`, () => {
        assert.deepEqual(testVm.vm.evaluate(expression, '127.0.0.1'), { ok: true, text: expected });
      });
    }
  });

  describe('req: evaluation (firmware exec_request)', () => {
    let testVm;
    before(async () => { testVm = await createTestVm(); });
    after(() => testVm.vm.close());

    it('runs a statement when the text is not an expression; no result is "nil"', () => {
      assert.deepEqual(testVm.vm.evaluate('evaluatedStatement = 5', '127.0.0.1'), { ok: true, text: 'nil' });
      assert.equal(testVm.vm.evaluate('evaluatedStatement', '127.0.0.1').text, '5');
    });

    it('trims the trailing CR LF and sets __req_from', () => {
      assert.deepEqual(testVm.vm.evaluate('__req_from\r\n', '192.168.1.7'), { ok: true, text: '192.168.1.7' });
    });

    it('answers "nil" with the error for a failing call', () => {
      const evaluation = testVm.vm.evaluate('error("boom")', '127.0.0.1');
      assert.equal(evaluation.ok, false);
      assert.equal(evaluation.text, 'nil');
      assert.match(evaluation.error, /boom/);
    });

    it('truncates the answer to the capacity', () => {
      assert.equal(testVm.vm.evaluate('string.rep("x", 100)', '127.0.0.1', 1000, 11).text, 'xxxxxxxxxx');
    });

    it('stops `while true do end` at the time limit and keeps the VM working', () => {
      const started = performance.now();
      const evaluation = testVm.vm.evaluate('while true do end', '127.0.0.1', 200);
      const elapsedMs = performance.now() - started;
      assert.equal(evaluation.ok, false);
      assert.match(evaluation.error, /time limit \(200 ms\)/);
      assert.ok(elapsedMs >= 200 && elapsedMs < 1000, `stopped after ${elapsedMs} ms`);
      assert.equal(testVm.vm.evaluate('1 + 1', '127.0.0.1').text, '2');
    });

    it('runs nested in a host function on the calling thread (req: inside SYSTEM.Loop)', () => {
      testVm.vm.registerFunction('loop', () => [testVm.vm.evaluate('__req_from .. ":" .. innerValue', '10.0.0.7').text]);
      testVm.vm.registerFunction('threadKind', () =>
        [testVm.vm.evaluate('select(2, coroutine.running()) and "main" or "coroutine"', '10.0.0.7').text]);
      testVm.vm.runChunk(`
        innerValue = 5
        nestedResult = __clu.loop()
        coroutine.wrap(function() threadResult = __clu.threadKind() end)()
      `, '=nested');
      assert.equal(testVm.vm.evaluate('nestedResult', '127.0.0.1').text, '10.0.0.7:5');
      assert.equal(testVm.vm.evaluate('threadResult', '127.0.0.1').text, 'coroutine');
    });
  });

  describe('__clu host functions and the value codec', () => {
    let testVm;
    before(async () => { testVm = await createTestVm(); });
    after(() => testVm.vm.close());

    it('round-trips every value type through Lua → host → Lua', () => {
      testVm.vm.registerFunction('echo', (...values) => values);
      testVm.vm.runChunk(`
        local integer, float, text, nested, largest, missing, flag =
          __clu.echo(42, 2.5, "zażółć", {1, 2, {3}, key = "value", [10] = true}, math.maxinteger, nil, false)
        assert(math.type(integer) == "integer" and integer == 42)
        assert(math.type(float) == "float" and float == 2.5)
        assert(text == "zażółć")
        assert(nested[1] == 1 and nested[2] == 2 and nested[3][1] == 3)
        assert(nested.key == "value" and nested[10] == true)
        assert(largest == math.maxinteger)
        assert(missing == nil and flag == false)
        assert(select("#", __clu.echo(nil, nil)) == 2)
      `, '=echo');
    });

    it('passes OBJECT tables as descriptors, not as tables', () => {
      let received;
      testVm.vm.registerFunction('inspect', (descriptor) => { received = descriptor; });
      testVm.vm.runChunk(`
        local module = { _name = "mm_1", _class = 2, _sn = 0x13ab6c81, _hwType = 0x1e, _f = {}, _ev = {} }
        __clu.inspect({ _name = "DOU0001", _class = 4, _module = module, _channel = 3, _f = {}, _ev = { function() end } })
      `, '=inspect');
      assert.ok(received instanceof LuaObjectDescriptor);
      assert.deepEqual({ ...received }, {
        name: 'DOU0001', classId: 4, serialNumber: null, hardwareType: null, ipAddress: null, channel: 3, moduleName: 'mm_1',
      });
    });

    it('rejects a function argument with an error naming the __clu function', () => {
      testVm.vm.registerFunction('accept', () => {});
      assert.equal(testVm.vm.evaluate('select(2, pcall(__clu.accept, 1, function() end))', '127.0.0.1').text,
        '__clu.accept: argument 2: cannot pass a function, userdata or thread');
    });

    it('rejects tables nested deeper than 8', () => {
      assert.match(testVm.vm.evaluate('select(2, pcall(__clu.accept, {{{{{{{{{1}}}}}}}}}))', '127.0.0.1').text,
        /tables nested too deep/);
    });

    it('raises a host exception as a Lua error', () => {
      testVm.vm.registerFunction('refuse', () => { throw new Error('host says no'); });
      assert.equal(testVm.vm.evaluate('select(2, pcall(__clu.refuse))', '127.0.0.1').text, 'host says no');
    });

    it('sets __clu fields from the host', () => {
      testVm.vm.setCluField('root', '/a');
      testVm.vm.setCluField('sn', 0x12345678);
      assert.equal(testVm.vm.evaluate('__clu.root .. " " .. __clu.sn', '127.0.0.1').text, '/a 305419896');
    });

    it('codec: TS encode / decode round trip', () => {
      const table = new LuaTable([1, 'two', null], new Map([['key', 2.5], [10, true]]));
      const decoded = decodeSingleValue(encodeSingleValue(table));
      assert.deepEqual(decoded, table);
      assert.deepEqual(decodeValueList(encodeValueList([2n ** 62n, -0.5, 'ü'])), [2n ** 62n, -0.5, 'ü']);
      assert.deepEqual(decodeSingleValue(encodeSingleValue({ key: [1, 2] })),
        new LuaTable([], new Map([['key', new LuaTable([1, 2])]])));
      assert.throws(() => encodeSingleValue(2n ** 63n), RangeError);
      assert.throws(() => encodeSingleValue([[[[[[[[[1]]]]]]]]]), /nested too deep/);
    });
  });

  describe('limits', () => {
    it('memory limit: a Lua "not enough memory" error, not a crash; the VM keeps working', async () => {
      const testVm = await createTestVm({ memoryLimitBytes: MEGABYTE });
      try {
        assert.throws(() => testVm.vm.runChunk('local filler = {} for i = 1, 1e7 do filler[i] = i end', '=fill'),
          (error) => error instanceof LuaError && /not enough memory/.test(error.message));
        assert.equal(testVm.vm.evaluate('1 + 1', '127.0.0.1').text, '2');
      } finally {
        testVm.vm.close();
      }
    });

    it('C recursion limit is 120 (LUAI_MAXCCALLS)', async () => {
      const testVm = await createTestVm();
      try {
        const nestedExpression = (depth) => `"return " .. string.rep("(", ${depth}) .. "1" .. string.rep(")", ${depth})`;
        assert.equal(testVm.vm.evaluate(`load(${nestedExpression(100)})()`, '127.0.0.1').text, '1');
        assert.match(testVm.vm.evaluate(`select(2, load(${nestedExpression(130)}))`, '127.0.0.1').text,
          /C levels \(limit is 120\)/);
        // pcall nesting: C stack overflow just below 120 levels (the req: call holds a few)
        const pcallDepth = Number(testVm.vm.evaluate(
          '(function() local depth = 0 local function f() depth = depth + 1 return pcall(f) end f() return depth end)()',
          '127.0.0.1').text);
        assert.ok(pcallDepth > 100 && pcallDepth < 120, `pcall depth ${pcallDepth}`);
      } finally {
        testVm.vm.close();
      }
    });

    it('an unwind request escapes every pcall', async () => {
      const testVm = await createTestVm();
      try {
        testVm.vm.registerFunction('requestUnwind', () => { testVm.host.unwindRequested = true; });
        assert.throws(() => testVm.vm.runChunk(`
          __clu.requestUnwind()
          while true do pcall(function() while true do end end) end
        `, '=main'), /reload/);
      } finally {
        testVm.host.unwindRequested = false;
        testVm.vm.close();
      }
    });

    it('os.exit() ends the VM with LuaExitError, also from a nested evaluate; process.exitCode is kept', async () => {
      const testVm = await createTestVm();
      testVm.vm.registerFunction('serve', () => { testVm.vm.evaluate('os.exit(3)', '127.0.0.1'); });
      assert.throws(() => testVm.vm.runChunk('__clu.serve() error("not reached")', '=main'),
        (error) => error instanceof LuaExitError && error.exitStatus === 3);
      assert.equal(process.exitCode, undefined);
      assert.throws(() => testVm.vm.evaluate('1', '127.0.0.1'), /closed/);
      testVm.close(); // no __shutdown on the dead VM
    });

    it('close runs __shutdown', async () => {
      const testVm = await createTestVm();
      let shutdownCalled = false;
      testVm.vm.registerFunction('flushed', () => { shutdownCalled = true; });
      testVm.vm.runChunk('local flushed = __clu.flushed function __shutdown() flushed() end', '=hooks');
      testVm.vm.close();
      assert.equal(shutdownCalled, true);
    });
  });

  describe('sandbox after the prelude', { skip: PRELUDE_SKIP }, () => {
    let testVm;
    before(async () => {
      testVm = await createTestVm({ withDrive: true });
      testVm.vm.setCluField('root', '/a');
      testVm.vm.runChunk(`
        binaryChunk = string.dump(function() return 1 end)
        local file = assert(io.open("/a/BINARY.lua", "wb"))
        file:write(binaryChunk)
        file:close()
      `, '=before-prelude');
      testVm.vm.runChunk(readFileSync(PRELUDE_PATH), '=prelude');
    });
    after(() => testVm.close());

    it('string.dump is gone', () => {
      assert.equal(testVm.vm.evaluate('string.dump', '127.0.0.1').text, 'nil');
    });

    for (const [loader, expression] of [
      ['load', 'select(2, load(binaryChunk))'],
      ['loadfile', 'select(2, loadfile("/a/BINARY.lua"))'],
      ['require', 'select(2, pcall(require, "BINARY"))'],
    ]) {
      it(`${loader} rejects a binary chunk`, () => {
        assert.match(testVm.vm.evaluate(expression, '127.0.0.1').text, /binary chunk/);
      });
    }
  });

  describe('files', () => {
    let testVm;
    before(async () => { testVm = await createTestVm({ withDrive: true }); });
    after(() => testVm.close());

    it('io.open inside the a:\\ mount reads and writes host files', () => {
      writeFileSync(join(testVm.driveDirectory, 'FROMHOST.TXT'), 'from host');
      testVm.vm.runChunk(`
        local input = assert(io.open("/a/FROMHOST.TXT", "r"))
        hostText = input:read("a")
        input:close()
        local output = assert(io.open("/a/FROMLUA.TXT", "w"))
        output:write("from lua")
        output:close()
      `, '=files');
      assert.equal(testVm.vm.evaluate('hostText', '127.0.0.1').text, 'from host');
      assert.equal(readFileSync(join(testVm.driveDirectory, 'FROMLUA.TXT'), 'utf8'), 'from lua');
    });

    for (const path of ['/etc/passwd', '/a/../../etc/passwd', '/a/../etc/hostname']) {
      it(`io.open outside the mount fails: ${path}`, () => {
        assert.equal(testVm.vm.evaluate(`io.open("${path}") == nil`, '127.0.0.1').text, 'true');
      });
    }
  });

  describe('drive a:\\ with FAT name lookup (Drives.ts)', () => {
    let driveDirectory;
    let vm;
    before(async () => {
      driveDirectory = mkdtempSync(join(tmpdir(), 'luavm-fat-'));
      writeFileSync(join(driveDirectory, 'USER.LUA'), 'return "user-ok"');
      vm = await LuaVm.create({
        memoryLimitBytes: 4 * MEGABYTE,
        host: { monotonicMilliseconds: () => performance.now(), wallSeconds: () => 0, isUnwindRequested: () => false },
        mounts: [aDriveMount(driveDirectory)],
        print: (text) => console.log(text),
        printErr: (text) => console.error(text),
      });
    });
    after(() => {
      vm.close();
      rmSync(driveDirectory, { recursive: true, force: true });
    });

    it('finds an upper-case host file under any case (require "user" → USER.LUA)', () => {
      vm.runChunk('package.path = "/a/?.lua"', '=path');
      assert.equal(vm.evaluate('require "user"', '127.0.0.1').text, 'user-ok');
      assert.equal(vm.evaluate('io.open("/a/User.Lua") ~= nil', '127.0.0.1').text, 'true');
    });

    it('creates new files with the case Lua gives, and writes existing ones under their host name', () => {
      vm.runChunk(`
        local created = assert(io.open("/a/new.txt", "w")) created:write("new") created:close()
        local existing = assert(io.open("/a/user.lua", "w")) existing:write("rewritten") existing:close()
      `, '=write');
      assert.equal(readFileSync(join(driveDirectory, 'new.txt'), 'utf8'), 'new');
      assert.equal(readFileSync(join(driveDirectory, 'USER.LUA'), 'utf8'), 'rewritten');
      assert.equal(existsSync(join(driveDirectory, 'user.lua')), false);
    });
  });

  describe('time: virtual clock and POSIX zone rules', () => {
    let testVm;
    before(async () => { testVm = await createTestVm(); });
    after(() => testVm.vm.close());

    it('os.time() follows the virtual clock', () => {
      testVm.host.wallSeconds = 1_800_000_000.75;
      assert.equal(testVm.vm.evaluate('os.time()', '127.0.0.1').text, '1800000000');
    });

    for (const [description, utcSeconds, expected] of [
      ['Warsaw spring: last second of CET', Date.UTC(2026, 2, 29, 0, 59, 59) / 1000, '2026-03-29 01:59:59 +0100 CET'],
      ['Warsaw spring: first second of CEST', Date.UTC(2026, 2, 29, 1, 0, 0) / 1000, '2026-03-29 03:00:00 +0200 CEST'],
      ['Warsaw autumn: last second of CEST', Date.UTC(2026, 9, 25, 0, 59, 59) / 1000, '2026-10-25 02:59:59 +0200 CEST'],
      ['Warsaw autumn: first second of CET', Date.UTC(2026, 9, 25, 1, 0, 0) / 1000, '2026-10-25 02:00:00 +0100 CET'],
    ]) {
      it(`os.date: ${description}`, () => {
        testVm.vm.setZone(WARSAW_RULE);
        testVm.host.wallSeconds = utcSeconds;
        assert.equal(testVm.vm.evaluate('os.date("%Y-%m-%d %H:%M:%S %z %Z")', '127.0.0.1').text, expected);
      });
    }

    it('os.date("!…") stays UTC and *t carries isdst', () => {
      testVm.vm.setZone(WARSAW_RULE);
      testVm.host.wallSeconds = Date.UTC(2026, 6, 1, 10, 0, 0) / 1000;
      assert.equal(testVm.vm.evaluate('os.date("!%H:%M")', '127.0.0.1').text, '10:00');
      assert.equal(testVm.vm.evaluate('os.date("*t").isdst', '127.0.0.1').text, 'true');
    });

    for (const [description, fields, expectedUtcSeconds] of [
      ['summer time', 'year = 2026, month = 7, day = 1, hour = 12', Date.UTC(2026, 6, 1, 10) / 1000],
      ['winter time', 'year = 2026, month = 1, day = 15, hour = 12', Date.UTC(2026, 0, 15, 11) / 1000],
      ['ambiguous autumn hour: first (CEST)', 'year = 2026, month = 10, day = 25, hour = 2, min = 30', Date.UTC(2026, 9, 25, 0, 30) / 1000],
      ['spring gap: read as CET', 'year = 2026, month = 3, day = 29, hour = 2, min = 30', Date.UTC(2026, 2, 29, 1, 30) / 1000],
      ['out-of-range fields normalised', 'year = 2026, month = 13, day = 1, hour = 0', Date.UTC(2027, 0, 1, -1) / 1000],
    ]) {
      it(`os.time{…} in the CLU zone: ${description}`, () => {
        testVm.vm.setZone(WARSAW_RULE);
        assert.equal(testVm.vm.evaluate(`os.time{ ${fields} }`, '127.0.0.1').text, String(expectedUtcSeconds));
      });
    }

    it('southern hemisphere rule (Sydney): daylight time across the new year', () => {
      testVm.vm.setZone(SYDNEY_RULE);
      testVm.host.wallSeconds = Date.UTC(2026, 0, 15, 0, 0, 0) / 1000;
      assert.equal(testVm.vm.evaluate('os.date("%H:%M %z %Z")', '127.0.0.1').text, '11:00 +1100 AEDT');
      testVm.host.wallSeconds = Date.UTC(2026, 6, 15, 0, 0, 0) / 1000;
      assert.equal(testVm.vm.evaluate('os.date("%H:%M %z %Z")', '127.0.0.1').text, '10:00 +1000 AEST');
    });

    it('quoted names and minute offsets', () => {
      testVm.vm.setZone('<+0330>-3:30');
      testVm.host.wallSeconds = Date.UTC(2026, 0, 1, 0, 0, 0) / 1000;
      assert.equal(testVm.vm.evaluate('os.date("%H:%M %z %Z")', '127.0.0.1').text, '03:30 +0330 +0330');
    });

    it('rejects rule forms the firmware table does not use', () => {
      assert.throws(() => testVm.vm.setZone('CET-1CEST,J60,J300'), /unsupported time zone rule/);
      assert.throws(() => testVm.vm.setZone('X1'), /unsupported time zone rule/);
    });
  });
});

/** VM with a controllable host: `testVm.host.wallSeconds`, `.unwindRequested`. */
async function createTestVm({ memoryLimitBytes = 4 * MEGABYTE, withDrive = false } = {}) {
  const host = {
    wallSeconds: 1_800_000_000,
    unwindRequested: false,
    monotonicMilliseconds: () => performance.now(),
  };
  const driveDirectory = withDrive ? mkdtempSync(join(tmpdir(), 'luavm-drive-')) : null;
  const vm = await LuaVm.create({
    memoryLimitBytes,
    host: {
      monotonicMilliseconds: () => host.monotonicMilliseconds(),
      wallSeconds: () => host.wallSeconds,
      isUnwindRequested: () => host.unwindRequested,
    },
    mounts: driveDirectory ? [{ virtualPath: '/a', hostDirectory: driveDirectory }] : [],
    print: (text) => console.log(text),
    printErr: (text) => console.error(text),
  });
  return {
    vm,
    host,
    driveDirectory,
    close() {
      vm.close();
      if (driveDirectory) rmSync(driveDirectory, { recursive: true, force: true });
    },
  };
}
