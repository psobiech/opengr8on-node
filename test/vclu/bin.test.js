// bin/vclu.js command line (TODO.md 2.3): help, usage errors (exit code 2), nothing written then.
// Serving is covered by Server.test.js: the CLI accepts only non-loopback interfaces.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VCLU_BIN = fileURLToPath(new URL('../../bin/vclu.js', import.meta.url));
const EXIT_USAGE = 2;

describe('bin/vclu.js command line', () => {
  it('--help prints the usage and exits 0', () => {
    const run = runVclu(['--help']);
    assert.equal(run.status, 0);
    assert.match(run.stdout, /^Usage: vclu/);
  });

  for (const [description, commandLineArguments, expectedMessage] of [
    ['an unknown option', ['--bogus'], /bogus/],
    ['an unknown log level', ['--log-level', 'loud'], /unknown --log-level: loud/],
    ['the interface twice', ['-i', 'eth0', 'eth1'], /give the interface once/],
    ['an interface that does not exist', ['--interface', 'no-such-interface0'], /cannot find interface: no-such-interface0/],
    ['a setup window that is not a number of seconds', ['--setup-window', '1.5'], /--setup-window must be 0..86400 seconds: 1.5/],
    ['a setup window over a day', ['--setup-window', '86401'], /--setup-window must be 0..86400 seconds/],
    ['a malformed extra module', ['--extra-modules', '1:2:3:4 nope'], /bad --extra-modules entry: nope/],
  ]) {
    it(`rejects ${description} with exit code 2 and creates no runtime directory`, () => {
      const parentDirectory = mkdtempSync(join(tmpdir(), 'vclu-bin-'));
      try {
        const runtimeDirectory = join(parentDirectory, 'runtime');
        const run = runVclu([...commandLineArguments, '--runtime-dir', runtimeDirectory]);
        assert.equal(run.status, EXIT_USAGE, run.stderr);
        assert.match(run.stderr, expectedMessage);
        assert.match(run.stderr, /Usage: vclu/);
        assert.equal(existsSync(runtimeDirectory), false);
      } finally {
        rmSync(parentDirectory, { recursive: true, force: true });
      }
    });
  }
});

function runVclu(commandLineArguments) {
  return spawnSync(process.execPath, [VCLU_BIN, ...commandLineArguments], { encoding: 'utf8', timeout: 10_000 });
}
