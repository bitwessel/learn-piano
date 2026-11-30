/**
 * Wait-mode evaluation on real piano samples, clean recording: recall, latency and false accepts on a
 * reduced set of scenarios (`detector.sweep.test.ts` runs the full one).
 */
import { describe, it } from 'vitest';
import { checkCondition, samplesAvailable } from './helpers/evalSuite';

describe.skipIf(!samplesAvailable())('detector evaluation', () => {
  it('samples · clean 44.1k', () => checkCondition('samples · clean 44.1k', 0.96, 0.85));
});
