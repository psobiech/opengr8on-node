// DiagnosticPack (TODO.md 3.1 req_diagnostic_refresh, 3.8): m:\DIAGNOSTIC_PACK.JSON as the firmware's
// clu_diag_write formats it (cJSON, tab indent), without TF-Bus modules.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeDiagnosticPack } from '../../../dist/vclu/diag/DiagnosticPack.js';

const DEVICE_CONFIG = {
  sn: 0x0c0ffee1, mac: 'A1B2C3D4E5F6', hwType: 0x13, hwVer: 1, fwType: 3, fwApiVer: 0x00aa55aa,
  fwVer: '00aa55aa-0000', status: 'OK', tfbusDevices: [],
};

describe('writeDiagnosticPack', () => {
  it('writes the firmware layout byte for byte', () => {
    const directory = mkdtempSync(join(tmpdir(), 'vclu-diag-'));
    try {
      const mDriveDirectory = join(directory, 'm');
      assert.equal(writeDiagnosticPack(mDriveDirectory, DEVICE_CONFIG, '192.168.1.20', false), 0);
      assert.equal(readFileSync(join(mDriveDirectory, 'DIAGNOSTIC_PACK.JSON'), 'utf8'), [
        '{',
        `\t"sn":\t${0x0c0ffee1},`,
        '\t"status":\t"OK",',
        '\t"ipAddress":\t"192.168.1.20",',
        '\t"cloudConn":\tfalse,',
        '\t"voltage":\t0,',
        `\t"hwType":\t${0x13},`,
        '\t"hwVer":\t1,',
        '\t"fwType":\t3,',
        `\t"fwApiVer":\t${0x00aa55aa},`,
        '\t"fwVer":\t"00aa55aa-0000",',
        '\t"tfbusDiagnostic":\t[]',
        '}',
      ].join('\n'));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns 1 when the m:\\ directory cannot be made', () => {
    const directory = mkdtempSync(join(tmpdir(), 'vclu-diag-'));
    try {
      const blockingFile = join(directory, 'm');
      writeFileSync(blockingFile, 'not a directory');
      assert.equal(writeDiagnosticPack(blockingFile, DEVICE_CONFIG, '192.168.1.20', false), 1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
