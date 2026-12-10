/**
 * CLU identity and project key (port of clu_state_load / clu_state_factory_keys /
 * clu_state_save_keys in main/clu_state.c). Kept in runtime/state/identity.json, the vCLU's NVS
 * namespace "clu": serial number, PIN and the project key + IV. The MAC is the host interface's.
 *
 * - Serial: random, 31 bits, never 0.
 * - PIN: 8 characters A–Z0–9 (~41 bits), unbiased. It is the CLU's only secret before OM sets a
 *   project key: the factory project key is default_key(PIN), with a random IV.
 * - Variant: CLU_ZWAVE_2 (D4) — what OM picks the interface XML and OM.LUA dialect by.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { CipherKey } from '../../CipherKey.js';
import { IV_BYTES, KEY_BYTES, PIN_CHARACTERS } from '../../constants.js';
import { randomBytes } from '../../util/random.js';
import type { TaggedLogger } from '../log/Logger.js';
import type { StateStore } from './StateStore.js';

/** What OM reads as the device type (CONFIG.JSON, config.txt, the diagnostic pack). */
export interface DeviceVariant {
  hardwareType: number;
  hardwareVersion: number;
  firmwareType: number;
  firmwareApiVersion: number;
  firmwareVersion: string;
}

/**
 * Firmware clu_state.h: CLU_ZWAVE_2 with the latest firmware 5.15.24 (build 2635); OM selects
 * clu_ZWAVE_2_ft00000003_fv203_ht00000013_hv00000001.xml for it.
 */
export const CLU_ZWAVE_2: DeviceVariant = Object.freeze({
  hardwareType: 0x13,
  hardwareVersion: 0x01,
  firmwareType: 0x03,
  firmwareApiVersion: 0x203,
  firmwareVersion: '5.15.24-2635',
});

export interface DeviceIdentity {
  serialNumber: number;
  /** 12 upper-case hex digits, no separators (firmware g_clu.mac; the discovery answer). */
  macAddress: string;
  /** Private key printed on the CLU's label; console only, never logged. */
  pin: string;
  variant: DeviceVariant;
}

export interface LoadedIdentity {
  identity: DeviceIdentity;
  projectKey: CipherKey;
}

/** runtime/state/identity.json. */
const IDENTITY_STATE_NAME = 'identity';
const PIN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
/** 252 = 7 * 36: random bytes from 252 up are drawn again, so every PIN character is equally likely. */
const PIN_BYTE_LIMIT = 252;
/** Before identity.json: keys in runtime/keys.json, serial in a:\CONFIG.JSON. */
const LEGACY_KEYS_FILE_NAME = 'keys.json';
const LEGACY_DEVICE_CONFIG_FILE_NAME = 'CONFIG.JSON';

interface StoredIdentity {
  serialNumber: number;
  pin: string;
  projectKey: string;
  projectIV: string;
}

export interface LoadIdentityOptions {
  stateStore: StateStore;
  /** The host interface's MAC (any separators / case). */
  macAddress: string;
  /** Where an older vCLU kept keys.json, and its drive a:\ (CONFIG.JSON with the serial). */
  legacyRuntimeDirectory: string;
  legacyADriveDirectory: string;
  log: TaggedLogger;
}

/** Firmware clu_state_load: the stored identity, else a migrated or a new one (then stored). */
export function loadIdentity(options: LoadIdentityOptions): LoadedIdentity {
  const macAddress = normalizeMacAddress(options.macAddress);
  const stored = parseStoredIdentity(options.stateStore.read(IDENTITY_STATE_NAME, (error) => {
    options.log.error(`${IDENTITY_STATE_NAME} state unreadable, a new identity is made: ${error.message}`);
  }));
  if (stored !== null) {
    return {
      identity: { serialNumber: stored.serialNumber, macAddress, pin: stored.pin, variant: CLU_ZWAVE_2 },
      projectKey: new CipherKey(Buffer.from(stored.projectKey, 'base64'), Buffer.from(stored.projectIV, 'base64')),
    };
  }
  const loaded = readLegacyIdentity(options, macAddress) ?? createIdentity(macAddress);
  saveIdentity(options.stateStore, loaded.identity, loaded.projectKey);
  return loaded;
}

/** Firmware clu_state_save_keys (req_set_key). */
export function saveIdentity(stateStore: StateStore, identity: DeviceIdentity, projectKey: CipherKey): void {
  const stored: StoredIdentity = {
    serialNumber: identity.serialNumber,
    pin: identity.pin,
    projectKey: projectKey.getSecretKey().toString('base64'),
    projectIV: projectKey.getIV().toString('base64'),
  };
  stateStore.write(IDENTITY_STATE_NAME, stored);
}

/** "aa:bb:cc:dd:ee:ff" (os.networkInterfaces) → "AABBCCDDEEFF". */
export function normalizeMacAddress(macAddress: string): string {
  return macAddress.replace(/[^0-9a-f]/gi, '').toUpperCase().padStart(12, '0').slice(-12);
}

function createIdentity(macAddress: string): LoadedIdentity {
  let serialNumber = 0;
  while (serialNumber === 0) serialNumber = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const pin = generatePin();
  return { identity: { serialNumber, macAddress, pin, variant: CLU_ZWAVE_2 }, projectKey: factoryProjectKey(pin) };
}

/** Firmware clu_state_factory_keys: default_key(PIN) with a random IV. */
export function factoryProjectKey(pin: string): CipherKey {
  return CipherKey.getInitialCipherKey(randomBytes(IV_BYTES), Buffer.from(pin, 'ascii'));
}

/** Firmware clu_state_load: 8 characters A–Z0–9, without modulo bias. */
export function generatePin(nextRandomByte: () => number = () => randomBytes(1)[0]): string {
  let pin = '';
  while (pin.length < PIN_CHARACTERS) {
    const randomByte = nextRandomByte();
    if (randomByte < PIN_BYTE_LIMIT) pin += PIN_ALPHABET[randomByte % PIN_ALPHABET.length];
  }
  return pin;
}

/**
 * An older vCLU's identity: keys + PIN from runtime/keys.json, serial from a:\CONFIG.JSON. Both
 * must be readable; keys.json is renamed to keys.json.migrated afterwards.
 */
function readLegacyIdentity(options: LoadIdentityOptions, macAddress: string): LoadedIdentity | null {
  const keysPath = join(options.legacyRuntimeDirectory, LEGACY_KEYS_FILE_NAME);
  const deviceConfigPath = join(options.legacyADriveDirectory, LEGACY_DEVICE_CONFIG_FILE_NAME);
  if (!existsSync(keysPath) || !existsSync(deviceConfigPath)) return null;
  try {
    const legacyKeys = JSON.parse(readFileSync(keysPath, 'utf8')) as { key: string; iv: string; pin: string };
    const legacyDeviceConfig = JSON.parse(readFileSync(deviceConfigPath, 'utf8')) as { sn: number };
    const projectKey = new CipherKey(Buffer.from(legacyKeys.key, 'base64'), Buffer.from(legacyKeys.iv, 'base64'));
    const pin = Buffer.from(legacyKeys.pin, 'base64').toString('ascii');
    const serialNumber = legacyDeviceConfig.sn;
    if (!isValidIdentity(serialNumber, pin, projectKey)) throw new Error('unexpected values');
    renameSync(keysPath, `${keysPath}.migrated`);
    options.log.info(`identity migrated from ${LEGACY_KEYS_FILE_NAME} and ${LEGACY_DEVICE_CONFIG_FILE_NAME}`);
    return { identity: { serialNumber, macAddress, pin, variant: CLU_ZWAVE_2 }, projectKey };
  } catch (error) {
    options.log.error(`cannot migrate ${keysPath}, a new identity is made: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function parseStoredIdentity(value: unknown): StoredIdentity | null {
  if (typeof value !== 'object' || value === null) return null;
  const stored = value as Partial<StoredIdentity>;
  if (typeof stored.projectKey !== 'string' || typeof stored.projectIV !== 'string') return null;
  const projectKey = new CipherKey(Buffer.from(stored.projectKey, 'base64'), Buffer.from(stored.projectIV, 'base64'));
  return isValidIdentity(stored.serialNumber, stored.pin, projectKey) ? stored as StoredIdentity : null;
}

function isValidIdentity(serialNumber: unknown, pin: unknown, projectKey: CipherKey): boolean {
  return typeof serialNumber === 'number' && Number.isInteger(serialNumber) && serialNumber > 0 && serialNumber <= 0xffffffff
    && typeof pin === 'string' && /^[A-Z0-9]{8}$/.test(pin)
    && projectKey.getSecretKey().length === KEY_BYTES && projectKey.getIV().length === IV_BYTES;
}
