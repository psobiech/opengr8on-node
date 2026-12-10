// StateStore (TODO.md D5): runtime/state/<name>.json, atomic writes, NVS-like reads.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../../../dist/vclu/config/StateStore.js';

describe('StateStore', () => {
  let parentDirectory;
  let stateDirectory;
  beforeEach(() => {
    parentDirectory = mkdtempSync(join(tmpdir(), 'vclu-state-'));
    stateDirectory = join(parentDirectory, 'state');
  });
  afterEach(() => rmSync(parentDirectory, { recursive: true, force: true }));

  it('reads undefined when nothing was stored (directory missing too)', () => {
    assert.equal(new StateStore(stateDirectory).read('clock'), undefined);
  });

  it('writes and reads back JSON, creating the directory, no temp file left', () => {
    const store = new StateStore(stateDirectory);
    store.write('clock', { offsetMilliseconds: -1500 });
    assert.deepEqual(store.read('clock'), { offsetMilliseconds: -1500 });
    assert.deepEqual(readdirSync(stateDirectory), ['clock.json']);
  });

  it('writes files readable by the owner only', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
    new StateStore(stateDirectory).write('keys', { key: 'secret' });
    assert.equal(statSync(join(stateDirectory, 'keys.json')).mode & 0o777, 0o600);
  });

  it('treats a corrupt file as missing and reports it', () => {
    const store = new StateStore(stateDirectory);
    store.write('clock', {});
    writeFileSync(join(stateDirectory, 'clock.json'), '{broken');
    const errors = [];
    assert.equal(store.read('clock', (error) => errors.push(error)), undefined);
    assert.equal(errors.length, 1);
  });

  it('rejects names that are not plain file names', () => {
    const store = new StateStore(stateDirectory);
    assert.throws(() => store.write('../escape', {}), /invalid state name/);
    assert.throws(() => store.read('a/b'), /invalid state name/);
  });
});
