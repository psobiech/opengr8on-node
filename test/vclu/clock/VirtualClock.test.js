// VirtualClock (TODO.md 2.3): wall clock = host clock + offset; SetDateTime moves the offset only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VirtualClock } from '../../../dist/vclu/clock/VirtualClock.js';

describe('VirtualClock', () => {
  it('without an offset reads the host clock', () => {
    const fakeHost = createFakeHostClock(1_700_000_000_000, 500);
    const clock = new VirtualClock(0, fakeHost);
    assert.equal(clock.wallMilliseconds(), 1_700_000_000_000);
    assert.equal(clock.wallSeconds(), 1_700_000_000);
    assert.equal(clock.monotonicMilliseconds(), 500);
  });

  it('setWallSeconds sets the offset, and the clock runs on with the host', () => {
    const fakeHost = createFakeHostClock(1_700_000_000_000, 500);
    const clock = new VirtualClock(0, fakeHost);
    clock.setWallSeconds(1_800_000_000);
    assert.equal(clock.offsetMilliseconds, 100_000_000_000);
    fakeHost.advance(2500);
    assert.equal(clock.wallSeconds(), 1_800_000_002.5);
    assert.equal(clock.monotonicMilliseconds(), 3000, 'monotonic time ignores the offset');
  });

  it('starts from a given offset (persisted SetDateTime)', () => {
    const clock = new VirtualClock(-3_600_000, createFakeHostClock(1_700_000_000_000, 0));
    assert.equal(clock.wallSeconds(), 1_699_996_400);
  });

  it('rejects an offset that is not finite', () => {
    const clock = new VirtualClock();
    assert.throws(() => { clock.offsetMilliseconds = Number.NaN; }, RangeError);
    assert.throws(() => clock.setWallSeconds(Number.POSITIVE_INFINITY), RangeError);
    assert.equal(clock.offsetMilliseconds, 0);
  });
});

function createFakeHostClock(wallMilliseconds, monotonicMilliseconds) {
  return {
    wallMilliseconds: () => wallMilliseconds,
    monotonicMilliseconds: () => monotonicMilliseconds,
    advance(milliseconds) {
      wallMilliseconds += milliseconds;
      monotonicMilliseconds += milliseconds;
    },
  };
}
