/**
 * m:\DIAGNOSTIC_PACK.JSON (port of clu_diag_write in main/clu_diag.c), in the layout of a real
 * CLU_ZWAVE_2: cJSON formatted, tab indent. OM reads sn, status, ipAddress, cloudConn, voltage,
 * hwType, hwVer, fwType, fwApiVer, fwVer and tfbusDiagnostic[]. Voltage is not measured: 0, as the
 * real CLU writes for modules without voltage reporting.
 *
 * No TF-Bus master yet (TODO.md 3.12): tfbusDiagnostic is empty, as on a firmware without a bus.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CLUDeviceConfig } from '../Config.js';

export const DIAGNOSTIC_PACK_FILE_NAME = 'DIAGNOSTIC_PACK.JSON';
/** Firmware error codes: 1 the m:\ directory, 2 the file. */
const DIRECTORY_ERROR = 1;
const FILE_ERROR = 2;

/** @returns 0, or the firmware's error code (resp_diagnostic_refresh:<session>:ERROR:<code>). */
export function writeDiagnosticPack(
  mDriveDirectory: string,
  device: CLUDeviceConfig,
  ipAddress: string,
  cloudConnected: boolean,
): number {
  try {
    mkdirSync(mDriveDirectory, { recursive: true });
  } catch {
    return DIRECTORY_ERROR;
  }
  const content = '{\n'
    + `\t"sn":\t${device.sn},\n`
    + '\t"status":\t"OK",\n'
    + `\t"ipAddress":\t"${ipAddress}",\n`
    + `\t"cloudConn":\t${cloudConnected},\n`
    + '\t"voltage":\t0,\n'
    + `\t"hwType":\t${device.hwType},\n`
    + `\t"hwVer":\t${device.hwVer},\n`
    + `\t"fwType":\t${device.fwType},\n`
    + `\t"fwApiVer":\t${device.fwApiVer},\n`
    + `\t"fwVer":\t"${device.fwVer}",\n`
    + '\t"tfbusDiagnostic":\t[]\n'
    + '}';
  try {
    writeFileSync(join(mDriveDirectory, DIAGNOSTIC_PACK_FILE_NAME), content);
  } catch {
    return FILE_ERROR;
  }
  return 0;
}
