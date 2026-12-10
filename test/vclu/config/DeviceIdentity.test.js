// DeviceIdentity (TODO.md 3.2): port of the identity part of the firmware's test_sys.c
// (clu_state_load): serial, PIN, factory key, persistence, migration from the older vCLU files.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CipherKey } from '../../../dist/CipherKey.js';
import {
  CLU_ZWAVE_2, generatePin, loadIdentity, normalizeMacAddress, saveIdentity,
} from '../../../dist/vclu/config/DeviceIdentity.js';
import { StateStore } from '../../../dist/vclu/config/StateStore.js';
import { InterfaceRegistry } from '../../../dist/parsers/interfaces/InterfaceRegistry.js';
import { Logger, LogLevel } from '../../../dist/vclu/log/Logger.js';

const INTERFACE_MAC = '24:6f:28:ab:cd:ef';

describe('DeviceIdentity', () => {
  let runtimeDirectory;
  let logEntries;
  beforeEach(() => {
    runtimeDirectory = mkdtempSync(join(tmpdir(), 'vclu-identity-'));
    mkdirSync(join(runtimeDirectory, 'root', 'a'), { recursive: true });
    logEntries = [];
  });
  afterEach(() => rmSync(runtimeDirectory, { recursive: true, force: true }));

  it('first start: random serial (31 bits), A-Z0-9 PIN, factory key default_key(PIN), stored', () => {
    const { identity, projectKey } = load();
    assert.ok(identity.serialNumber > 0 && identity.serialNumber <= 0x7fffffff);
    assert.match(identity.pin, /^[A-Z0-9]{8}$/);
    assert.equal(identity.macAddress, '246F28ABCDEF');
    assert.equal(identity.variant, CLU_ZWAVE_2);
    const factoryKey = CipherKey.generateDefaultKey(Buffer.from(identity.pin, 'ascii'));
    assert.ok(projectKey.getSecretKey().equals(factoryKey));
    const stored = JSON.parse(readFileSync(join(runtimeDirectory, 'state', 'identity.json'), 'utf8'));
    assert.equal(stored.serialNumber, identity.serialNumber);
    assert.equal(stored.pin, identity.pin);
    assert.equal(stored.projectIV, projectKey.getIV().toString('base64'));
  });

  it('restart: same serial, PIN and keys; a saved project key survives', () => {
    const first = load();
    const omProjectKey = CipherKey.random();
    saveIdentity(stateStore(), first.identity, omProjectKey);
    const second = load();
    assert.equal(second.identity.serialNumber, first.identity.serialNumber);
    assert.equal(second.identity.pin, first.identity.pin);
    assert.ok(second.projectKey.getSecretKey().equals(omProjectKey.getSecretKey()));
    assert.ok(second.projectKey.getIV().equals(omProjectKey.getIV()));
  });

  it('migrates keys.json + a:\\CONFIG.JSON of an older vCLU and renames keys.json', () => {
    const legacyKey = CipherKey.random();
    writeFileSync(join(runtimeDirectory, 'keys.json'), JSON.stringify({
      key: legacyKey.getSecretKey().toString('base64'),
      iv: legacyKey.getIV().toString('base64'),
      defaultIV: legacyKey.getIV().toString('base64'),
      pin: Buffer.from('1A2B3C4D').toString('base64'),
    }));
    writeFileSync(join(runtimeDirectory, 'root', 'a', 'CONFIG.JSON'), JSON.stringify({ sn: 0x12345678 }));
    const { identity, projectKey } = load();
    assert.equal(identity.serialNumber, 0x12345678);
    assert.equal(identity.pin, '1A2B3C4D');
    assert.ok(projectKey.getSecretKey().equals(legacyKey.getSecretKey()));
    assert.equal(existsSync(join(runtimeDirectory, 'keys.json')), false);
    assert.equal(existsSync(join(runtimeDirectory, 'keys.json.migrated')), true);
    assert.equal(load().identity.serialNumber, 0x12345678, 'identity.json is used from now on');
  });

  it('an unreadable identity.json or broken legacy files give a new identity, logged', () => {
    mkdirSync(join(runtimeDirectory, 'state'));
    writeFileSync(join(runtimeDirectory, 'state', 'identity.json'), '{');
    writeFileSync(join(runtimeDirectory, 'keys.json'), '{');
    writeFileSync(join(runtimeDirectory, 'root', 'a', 'CONFIG.JSON'), '{}');
    const { identity } = load();
    assert.match(identity.pin, /^[A-Z0-9]{8}$/);
    assert.equal(logEntries.filter((entry) => entry.level === LogLevel.error).length, 2);
  });

  it('OM finds the interface XML of the CLU_ZWAVE_2 variant', () => {
    const registry = InterfaceRegistry.fromDirectory(new URL('../../../docs/device-interfaces', import.meta.url).pathname);
    const { hardwareType, hardwareVersion, firmwareType, firmwareApiVersion } = CLU_ZWAVE_2;
    assert.ok(registry.getCLU(hardwareType, hardwareVersion, firmwareType, firmwareApiVersion));
  });

  function stateStore() {
    return new StateStore(join(runtimeDirectory, 'state'));
  }

  function load() {
    return loadIdentity({
      stateStore: stateStore(),
      macAddress: INTERFACE_MAC,
      legacyRuntimeDirectory: runtimeDirectory,
      legacyADriveDirectory: join(runtimeDirectory, 'root', 'a'),
      log: new Logger({ sinks: [(entry) => logEntries.push(entry)] }).tagged('server'),
    });
  }
});

describe('generatePin', () => {
  it('maps bytes below 252 onto A-Z0-9 and draws bytes from 252 up again (no modulo bias)', () => {
    const bytes = [252, 255, 0, 25, 26, 35, 36, 251, 253, 71, 7];
    assert.equal(generatePin(() => bytes.shift()), 'AZ09A99H');
  });
});

describe('normalizeMacAddress', () => {
  it('gives 12 upper-case hex digits without separators', () => {
    assert.equal(normalizeMacAddress('0a:1b:2c:3d:4e:5f'), '0A1B2C3D4E5F');
    assert.equal(normalizeMacAddress('0A1B2C3D4E5F'), '0A1B2C3D4E5F');
  });
});
