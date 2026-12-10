// Seeded pseudo-random generator for property tests (mulberry32): a failing run is repeated with
// the seed it reports. Not for cryptography.

/** Default seed; override with the PROPERTY_SEED environment variable. */
export const PROPERTY_SEED = Number(process.env.PROPERTY_SEED ?? 0x5eed1234);

export function createSeededRandom(seed = PROPERTY_SEED) {
  let state = seed >>> 0;
  const random = {
    seed,
    nextUint32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = state;
      mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return (mixed ^ (mixed >>> 14)) >>> 0;
    },
    /** Integer in [0, limit). */
    nextInt(limit) {
      return random.nextUint32() % limit;
    },
    bytes(count) {
      return Buffer.from(Array.from({ length: count }, () => random.nextInt(256)));
    },
    pick(items) {
      return items[random.nextInt(items.length)];
    },
  };
  return random;
}
