/** Shared body of the CI evaluation tests: one recording condition, hard limits on its results. */
import { expect } from 'vitest';
import { loadSampleBank } from './samples';
import { conditions, isCoreFamily, isTwoHandFamily, runRetrySuite, runSuite } from './suite';

/** Wrong-input classes in which a single false accept is a bug, not a statistical residue. */
const STRICT_NEGATIVES =
  /^(4× )?(silence|wrong [−+][12]$|wrong \+12|wrong other|chord with|two hands|2H note\+note|ringing tail|chord rings|other note rings)/;

export const CI_DENSITY = 0.25;
export const samplesAvailable = (): boolean => loadSampleBank() !== null;

export function checkCondition(name: string, minCoreRecall: number, minTwoHandRecall: number, maxEarly = 1): void {
  const cond = conditions(loadSampleBank()).find((c) => c.name === name);
  if (!cond) throw new Error(`Unknown condition: ${name}`);
  const { positives, negatives, report } = runSuite(cond, CI_DENSITY);
  console.log(report);

  for (const family of negatives.names().filter((n) => STRICT_NEGATIVES.test(n))) {
    expect(negatives.failures(family), family).toEqual([]);
  }
  // The remaining classes (a harmonically related key struck while the target still rings, …) are
  // allowed a rare slip; see the sweep for their measured rates.
  expect(negatives.falseAccepts).toBeLessThanOrEqual(1);
  expect(positives.early).toBeLessThanOrEqual(maxEarly);

  const core = positives.summary(isCoreFamily);
  expect(core.rate).toBeGreaterThanOrEqual(minCoreRecall);
  expect(core.p50).toBeLessThan(0.15);
  expect(core.p95).toBeLessThan(0.3);
  expect(positives.summary(isTwoHandFamily).rate).toBeGreaterThanOrEqual(minTwoHandRecall);
}

/**
 * The same step struck up to four times, and the same wrong input made four times: a correct
 * chord must not stay stuck, and repeating a mistake must not wear the detector down.
 */
export function checkRetries(name: string): void {
  const cond = conditions(loadSampleBank()).find((c) => c.name === name);
  if (!cond) throw new Error(`Unknown condition: ${name}`);
  const { rows, stuck, wrong, report } = runRetrySuite(cond, CI_DENSITY, {}, /2H |chord|tenths|octaves|ballad|wrong|two hands|silence/);
  console.log(report + (stuck.length ? `\nstill stuck after four strikes:\n  ${stuck.join('\n  ')}` : ''));

  let steps = 0;
  let afterTwo = 0;
  for (const row of rows.values()) {
    steps += row.n;
    afterTwo += row.n - row.by[1];
  }
  expect(afterTwo / steps).toBeLessThanOrEqual(0.03);
  expect(stuck.length).toBeLessThanOrEqual(1);
  for (const family of wrong.names().filter((n) => STRICT_NEGATIVES.test(n))) {
    expect(wrong.failures(family), family).toEqual([]);
  }
  expect(wrong.falseAccepts).toBeLessThanOrEqual(1);
}
