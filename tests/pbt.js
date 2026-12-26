import fc from 'fast-check';

// Fixed seed so a failing property is reproducible. Override with PBT_SEED.
export const SEED = Number.parseInt(process.env.PBT_SEED || '20261226', 10);

export const params = (numRuns = 80) => ({
  seed: SEED,
  numRuns,
  endOnFailure: true,
  verbose: true
});

export function check(property, numRuns = 80) {
  fc.assert(property, params(numRuns));
}

export async function checkAsync(property, numRuns = 40) {
  await fc.assert(property, params(numRuns));
}

export { fc };
