// ConfigFiles (TODO.md 3.2): a:\CONFIG.JSON, config.txt and the placeholders, ported from
// test_config_files in the firmware's test/host/test_sys.c (same values, same expected text).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseExtraModules, writeConfigFiles } from '../../../dist/vclu/config/ConfigFiles.js';

// The firmware host tests build with CLU_FW_API_VER 5 / CLU_FW_VERSION "1.0.0".
const HOST_TEST_IDENTITY = {
  serialNumber: 330017203,
  macAddress: '246F28ABCDEF',
  pin: 'ABCD1234',
  variant: { hardwareType: 0x13, hardwareVersion: 1, firmwareType: 3, firmwareApiVersion: 5, firmwareVersion: '1.0.0' },
};
const BUS_MODULES = [
  { serialNumber: 252017533, hardwareType: 3, hardwareVersion: 1, firmwareType: 3, firmwareApiVersion: 4, firmwareVersion: null },
  { serialNumber: 0x13ab6c81, hardwareType: 0x1e, hardwareVersion: 3, firmwareType: 2, firmwareApiVersion: 2, firmwareVersion: [2, 2, 4] },
];
/** The firmware host tests' CONFIG_CLU_DEBUG_EXTRA_MODULES: two modules, then a bad entry. */
const EXTRA_MODULES_TEXT = ' 19000001:19:02:02  28000001:ff:28:03 bad';

describe('writeConfigFiles', () => {
  let aDriveDirectory;
  before(() => {
    aDriveDirectory = mkdtempSync(join(tmpdir(), 'vclu-config-'));
    writeFileSync(join(aDriveDirectory, 'OM.LUA'), '-- project\n');
    const malformedEntries = [];
    const extraModules = parseExtraModules(EXTRA_MODULES_TEXT, (entry) => malformedEntries.push(entry));
    assert.deepEqual(malformedEntries, ['bad']);
    writeConfigFiles(aDriveDirectory, HOST_TEST_IDENTITY, [...BUS_MODULES, ...extraModules]);
  });
  after(() => rmSync(aDriveDirectory, { recursive: true, force: true }));

  it('CONFIG.JSON: CLU identity (lower-case MAC) + tfbusDevices', () => {
    assert.equal(readFileSync(join(aDriveDirectory, 'CONFIG.JSON'), 'utf8'),
      '{"sn":330017203,"mac":"24:6f:28:ab:cd:ef","hwType":19,"hwVer":1,"fwType":3,'
      + '"fwApiVer":5,"fwVer":"1.0.0","status":"OK","tfbusDevices":['
      + '{"sn":252017533,"hwType":3,"hwVer":1,"fwType":3,"fwApiVer":4,"fwVer":"0.0.0","status":"OK"},'
      + '{"sn":330001537,"hwType":30,"hwVer":3,"fwType":2,"fwApiVer":2,"fwVer":"2.2.4","status":"OK"},'
      + '{"sn":419430401,"hwType":25,"hwVer":1,"fwType":2,"fwApiVer":2,"fwVer":"0.0.0","status":"OK"},'
      + '{"sn":671088641,"hwType":255,"hwVer":1,"fwType":40,"fwApiVer":3,"fwVer":"0.0.0","status":"OK"}]}');
  });

  it('config.txt: LF-only identity lines + one line per bus module', () => {
    assert.equal(readFileSync(join(aDriveDirectory, 'config.txt'), 'utf8'),
      '00000000\n13aba9b3\n24:6f:28:ab:cd:ef\n00000003\n00000005\n00000013\n00000001\n'
      + '0f057b7d:03:03:04\n13ab6c81:1e:02:02\n19000001:19:02:02\n28000001:ff:28:03\n');
  });

  it('keeps OM.LUA, creates an empty USER.LUA and the CLOUD-PUBLIC.CRT placeholder', () => {
    assert.equal(readFileSync(join(aDriveDirectory, 'OM.LUA'), 'utf8'), '-- project\n');
    assert.equal(readFileSync(join(aDriveDirectory, 'USER.LUA'), 'utf8'), '');
    assert.match(readFileSync(join(aDriveDirectory, 'CLOUD-PUBLIC.CRT'), 'utf8'), /no Grenton cloud/);
  });

  it('keeps an existing certificate', () => {
    writeFileSync(join(aDriveDirectory, 'CLOUD-PUBLIC.CRT'), 'real cert');
    writeConfigFiles(aDriveDirectory, HOST_TEST_IDENTITY, []);
    assert.equal(readFileSync(join(aDriveDirectory, 'CLOUD-PUBLIC.CRT'), 'utf8'), 'real cert');
  });
});

describe('parseExtraModules', () => {
  it('reads "sn:hwType:fwType:fwApiVer" entries with hwVer 1 and no version', () => {
    assert.deepEqual(parseExtraModules('1e:3:3:4'), [
      { serialNumber: 0x1e, hardwareType: 3, hardwareVersion: 1, firmwareType: 3, firmwareApiVersion: 4, firmwareVersion: null },
    ]);
  });

  it('stops at the first malformed entry (a field over 0xff too)', () => {
    assert.deepEqual(parseExtraModules('1:2:3:100 2:2:2:2').length, 0);
    assert.deepEqual(parseExtraModules(''), []);
  });
});
