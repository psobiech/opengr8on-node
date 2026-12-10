/**
 * The a:\ files OM reads from a CLU (port of clu_state_write_config_files in main/clu_state.c):
 * - CONFIG.JSON: identity + tfbusDevices, in the firmware's field order, one line;
 * - config.txt: the same in the hex line format OM 1.12.1 imports the module list from, LF only
 *   (TFTP netascii adds the CR on the wire);
 * - empty OM.LUA / USER.LUA when absent: OM's "get configuration" aborts on a missing om.lua;
 * - a non-empty CLOUD-PUBLIC.CRT: OM then skips the Grenton cloud enrollment.
 */
import { closeSync, existsSync, openSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceIdentity } from './DeviceIdentity.js';

/** One bus module as the last discovery found it (firmware tfbus_device_t). */
export interface ModuleEntry {
  serialNumber: number;
  hardwareType: number;
  hardwareVersion: number;
  firmwareType: number;
  firmwareApiVersion: number;
  /** [major, minor, patch]; null before a VERSION_QUERY answer ("0.0.0"). */
  firmwareVersion: [number, number, number] | null;
}

const PLACEHOLDER_SCRIPTS = ['OM.LUA', 'USER.LUA'];
const CLOUD_CERTIFICATE_FILE_NAME = 'CLOUD-PUBLIC.CRT';
const CLOUD_CERTIFICATE_PLACEHOLDER = '# OpenGr8on CLU: no Grenton cloud. UseCloud controls the MQTT broker link.\n';

export function writeConfigFiles(aDriveDirectory: string, identity: DeviceIdentity, modules: readonly ModuleEntry[]): void {
  const { variant } = identity;
  const macAddress = identity.macAddress.toLowerCase().match(/.{2}/g)!.join(':');
  const moduleObjects = modules.map((module) =>
    `{"sn":${module.serialNumber},"hwType":${module.hardwareType},"hwVer":${module.hardwareVersion},`
    + `"fwType":${module.firmwareType},"fwApiVer":${module.firmwareApiVersion},`
    + `"fwVer":"${(module.firmwareVersion ?? [0, 0, 0]).join('.')}","status":"OK"}`);
  writeFileSync(join(aDriveDirectory, 'CONFIG.JSON'),
    `{"sn":${identity.serialNumber},"mac":"${macAddress}","hwType":${variant.hardwareType},`
    + `"hwVer":${variant.hardwareVersion},"fwType":${variant.firmwareType},"fwApiVer":${variant.firmwareApiVersion},`
    + `"fwVer":"${variant.firmwareVersion}","status":"OK","tfbusDevices":[${moduleObjects.join(',')}]}`);

  const configLines = [
    hex8(0),
    hex8(identity.serialNumber),
    macAddress,
    hex8(variant.firmwareType),
    hex8(variant.firmwareApiVersion),
    hex8(variant.hardwareType),
    hex8(variant.hardwareVersion),
    // Bus modules "sn:hwType:fwType:fwApiVer": where OM 1.12.1 reads the module list from.
    ...modules.map((module) =>
      `${hex8(module.serialNumber)}:${hex2(module.hardwareType)}:${hex2(module.firmwareType)}:${hex2(module.firmwareApiVersion)}`),
  ];
  writeFileSync(join(aDriveDirectory, 'config.txt'), `${configLines.join('\n')}\n`);

  for (const scriptName of PLACEHOLDER_SCRIPTS) {
    const scriptPath = join(aDriveDirectory, scriptName);
    if (!existsSync(scriptPath)) closeSync(openSync(scriptPath, 'w'));
  }
  const certificatePath = join(aDriveDirectory, CLOUD_CERTIFICATE_FILE_NAME);
  if (!existsSync(certificatePath) || statSync(certificatePath).size === 0) {
    writeFileSync(certificatePath, CLOUD_CERTIFICATE_PLACEHOLDER);
  }
}

/**
 * Firmware append_debug_modules (CLU_DEBUG_EXTRA_MODULES): "sn:hwType:fwType:fwApiVer" entries
 * (hex), separated by spaces; hwVer 1, fwVer "0.0.0". Parsing stops at the first malformed entry.
 */
export function parseExtraModules(text: string, onMalformed?: (entry: string) => void): ModuleEntry[] {
  const modules: ModuleEntry[] = [];
  for (const entry of text.trim().split(/ +/).filter((part) => part.length > 0)) {
    const match = /^([0-9a-f]{1,8}):([0-9a-f]{1,2}):([0-9a-f]{1,2}):([0-9a-f]{1,2})$/i.exec(entry);
    if (match === null) {
      onMalformed?.(entry);
      break;
    }
    const [serialNumber, hardwareType, firmwareType, firmwareApiVersion] = match.slice(1).map((field) => Number.parseInt(field, 16));
    modules.push({ serialNumber, hardwareType, hardwareVersion: 1, firmwareType, firmwareApiVersion, firmwareVersion: null });
  }
  return modules;
}

function hex8(value: number): string {
  return value.toString(16).padStart(8, '0');
}

function hex2(value: number): string {
  return value.toString(16).padStart(2, '0');
}
