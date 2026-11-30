/**
 * Wait-mode evaluation on real piano samples through a simulated phone microphone (bass roll-off, room, noise): recall, latency and false accepts on a
 * reduced set of scenarios (`detector.sweep.test.ts` runs the full one).
 */
import { describe, it } from 'vitest';
import { checkCondition, samplesAvailable } from './helpers/evalSuite';

describe.skipIf(!samplesAvailable())('detector evaluation', () => {
  it('samples · phone 48k', () => checkCondition('samples · phone 48k', 0.95, 0.82));
});
